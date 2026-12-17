require('dotenv').config();
const express = require('express');
const cors = require('cors');
const path = require('path');
const { Pool } = require('pg');

const app = express();
const PORT = process.env.PORT || 3001;

const pool = new Pool({
  host: process.env.DB_HOST,
  port: process.env.DB_PORT || 5432,
  database: process.env.DB_NAME,
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  ssl: { rejectUnauthorized: false }
});

// order_date/refund_date (and other event-date columns) are stored as timestamptz.
// Rather than converting to the reporting timezone in every individual query, set it once
// per pooled connection - DATE_TRUNC/::date casts on timestamptz columns then automatically
// bucket by the configured local calendar day/month everywhere in the app, not just wherever
// this touches. Single-tenant app (one client_config row), so there's no risk of one
// customer's timezone leaking into another's request on a reused connection.
// SET TIME ZONE doesn't accept a bind parameter ($1) - Postgres only allows a literal there.
// Safe to interpolate directly since it's validated against the IANA name pattern (letters,
// digits, underscore, +/-, slash-separated segments - e.g. "Europe/London", "Etc/GMT+5") before
// ever reaching here, both here and in the PUT /api/settings/config validation below.
const IANA_TZ_PATTERN = /^[A-Za-z0-9_+\-]+(\/[A-Za-z0-9_+\-]+)*$/;
pool.on('connect', async (client) => {
  try {
    const r = await client.query('SELECT timezone FROM client_config LIMIT 1');
    const tz = r.rows[0]?.timezone || 'UTC';
    await client.query(`SET TIME ZONE '${IANA_TZ_PATTERN.test(tz) ? tz : 'UTC'}'`);
  } catch (e) {
    console.error('[db] Failed to set session timezone, defaulting to UTC:', e.message);
  }
});

app.use(cors());
app.use(express.json());
app.use(express.text({ type: 'text/csv', limit: '10mb' }));
app.use(express.static(path.join(__dirname, '../client/build')));

// ─── VAT-EXCLUSIVE REPORTING: SCHEMA MIGRATION ──────────────────────────
// vat_rates holds one standard rate per country, editable via Settings, used to strip VAT
// out of revenue/fees for VAT-registered accounts (see getVatContext() below). Runs on every
// boot - CREATE/ALTER ...IF NOT EXISTS make it a no-op once applied, same self-migrating
// pattern amazon-spapi-proxy's /setup-db uses, just triggered automatically instead of by
// a manual call since this app has no dedicated setup endpoint.
(async function migrateVatSchema() {
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS vat_rates (
        country_code CHAR(2) PRIMARY KEY,
        country_name TEXT NOT NULL,
        standard_rate NUMERIC(5,2) NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      ALTER TABLE client_config ADD COLUMN IF NOT EXISTS company_country CHAR(2);
    `);
    await pool.query(`
      INSERT INTO vat_rates (country_code, country_name, standard_rate) VALUES
        ('GB','United Kingdom',20.00),('IE','Ireland',23.00),('DE','Germany',19.00),
        ('FR','France',20.00),('IT','Italy',22.00),('ES','Spain',21.00),('NL','Netherlands',21.00),
        ('BE','Belgium',21.00),('PL','Poland',23.00),('SE','Sweden',25.00),('AT','Austria',20.00),
        ('PT','Portugal',23.00),('DK','Denmark',25.00),('FI','Finland',25.50),('LU','Luxembourg',17.00),
        ('GR','Greece',24.00),('CZ','Czechia',21.00),('RO','Romania',19.00),('HU','Hungary',27.00),
        ('BG','Bulgaria',20.00),('HR','Croatia',25.00),('SK','Slovakia',20.00),('SI','Slovenia',22.00),
        ('EE','Estonia',22.00),('LV','Latvia',21.00),('LT','Lithuania',21.00),('MT','Malta',18.00),
        ('CY','Cyprus',19.00),('NO','Norway',25.00),('CH','Switzerland',8.10),
        ('US','United States',0.00),('CA','Canada',0.00),('AU','Australia',10.00)
      ON CONFLICT (country_code) DO NOTHING;
    `);
    // vat_divisor(country) / vat_divisor_seller(): centralize the "should we strip VAT, and by
    // how much" logic in SQL so every query (raw row-math or the v_sku_revenue/v_refunds_by_date
    // views below) can just divide an inclusive amount by the function call instead of each
    // reimplementing the CASE/JOIN. Both read client_config live (STABLE, not IMMUTABLE - safe
    // to call per-row since Postgres only needs to guarantee same result within one statement),
    // so a Settings change takes effect on the next query with no cache to invalidate.
    // - vat_divisor(country): sales-side. Amazon/Shopify charge VAT on a SALE based on the
    //   destination (ship-to) country, so this is per-order-line.
    // - vat_divisor_seller(): fee-side. Amazon/Shopify charge VAT on a seller's FEES based on
    //   the seller's own country of establishment, not the customer's - a single rate account-wide,
    //   not per order. See client_config.company_country.
    // Both return 1 (no-op) when not VAT-registered, or the rate's unknown.
    await pool.query(`
      CREATE OR REPLACE FUNCTION vat_divisor(p_country_code TEXT) RETURNS NUMERIC AS $FN$
        SELECT CASE
          WHEN NOT EXISTS (SELECT 1 FROM client_config WHERE vat_number IS NOT NULL AND TRIM(vat_number) <> '') THEN 1
          ELSE 1 + COALESCE((SELECT standard_rate FROM vat_rates WHERE country_code = p_country_code), 0) / 100.0
        END;
      $FN$ LANGUAGE sql STABLE;

      CREATE OR REPLACE FUNCTION vat_divisor_seller() RETURNS NUMERIC AS $FN$
        SELECT CASE
          WHEN NOT EXISTS (SELECT 1 FROM client_config WHERE vat_number IS NOT NULL AND TRIM(vat_number) <> '') THEN 1
          ELSE 1 + COALESCE((SELECT vr.standard_rate FROM client_config cc JOIN vat_rates vr ON vr.country_code = cc.company_country LIMIT 1), 0) / 100.0
        END;
      $FN$ LANGUAGE sql STABLE;

      -- Same rate lookup as vat_divisor_seller() above, but NOT gated on vat_registered.
      -- Amazon charges VAT on seller fees based on the seller's own country of establishment
      -- regardless of whether that seller happens to be VAT-registered (confirmed: this
      -- account's settled Commission is VAT-inclusive even though it isn't registered) - so
      -- this one always applies. Used to correct data (estimated fees, which come from a
      -- different Amazon API that returns VAT-exclusive amounts, to match the VAT-inclusive
      -- convention settled fees use), not to decide reporting presentation, which is what
      -- vat_divisor_seller() is for.
      -- LIMIT 1 on the subquery: client_config is meant to be single-row (see the LIMIT 1 used
      -- everywhere else this table is read), but isn't enforced by a constraint - without this,
      -- any duplicate row makes the whole query error with "more than one row returned by a
      -- subquery" instead of silently returning a wrong number.
      CREATE OR REPLACE FUNCTION seller_fee_vat_multiplier() RETURNS NUMERIC AS $FN$
        SELECT 1 + COALESCE((SELECT vr.standard_rate FROM client_config cc JOIN vat_rates vr ON vr.country_code = cc.company_country LIMIT 1), 0) / 100.0;
      $FN$ LANGUAGE sql STABLE;
    `);
    // Add shipping_country to the two shared revenue/refund views so every endpoint reading from
    // them (not just the ones with raw row-math) can apply vat_divisor(shipping_country) too.
    // Formulas otherwise unchanged from the original views - only the country column and its
    // upstream join are new.
    // shipping_country must be appended as the LAST column in each SELECT list -
    // CREATE OR REPLACE VIEW refuses to insert a new column in the middle of an existing
    // view's column list (only appending at the end is allowed), and the two views are
    // separate pool.query() calls so a mistake in one can't silently roll back the other.
    await pool.query(`
      CREATE OR REPLACE VIEW v_sku_revenue AS
      SELECT 'shopify'::text AS channel, sol.shopify_order_id::text AS order_id, sol.sku, sol.order_date,
        sol.product_title, sol.quantity,
        (sol.unit_price * sol.quantity::numeric)::numeric(12,2) AS gross_sales,
        (sol.discount_per_unit * sol.quantity::numeric)::numeric(12,2) AS sku_discount,
        COALESCE(sol.amount_refunded, 0)::numeric(12,2) AS refund_amount,
        ((sol.unit_price * sol.quantity::numeric) - (sol.discount_per_unit * sol.quantity::numeric))::numeric(12,2) AS net_revenue,
        false AS is_estimated_price,
        so.shipping_country
      FROM shopify_order_lines sol
      LEFT JOIN shopify_orders so ON so.shopify_order_id = sol.shopify_order_id
      UNION ALL
      SELECT 'amazon'::text AS channel, l.amazon_order_id AS order_id, l.sku, o.order_date,
        l.title AS product_title, l.quantity,
        ((COALESCE(NULLIF(l.unit_price, 0::numeric), lp.last_price, 0::numeric) * l.quantity::numeric) + COALESCE(l.shipping_price, 0::numeric))::numeric(12,2) AS gross_sales,
        COALESCE(l.promotion_discount, 0::numeric)::numeric(12,2) AS sku_discount,
        COALESCE(l.amount_refunded, 0::numeric)::numeric(12,2) AS refund_amount,
        ((COALESCE(NULLIF(l.unit_price, 0::numeric), lp.last_price, 0::numeric) * l.quantity::numeric) + COALESCE(l.shipping_price, 0::numeric) - COALESCE(l.promotion_discount, 0::numeric))::numeric(12,2) AS net_revenue,
        (l.unit_price = 0::numeric AND lp.last_price IS NOT NULL) AS is_estimated_price,
        o.shipping_country
      FROM amazon_order_lines l
      JOIN amazon_orders o ON o.amazon_order_id = l.amazon_order_id
      LEFT JOIN v_sku_last_price lp ON lp.sku = l.sku
      WHERE o.status <> 'Canceled'::text;
    `);
    await pool.query(`
      CREATE OR REPLACE VIEW v_refunds_by_date AS
      SELECT 'amazon'::text AS channel, r.amazon_order_id AS order_id, r.sku, r.refund_date,
        r.amount_refunded::numeric AS amount_refunded, r.quantity_refunded, o.shipping_country
      FROM amazon_order_line_refunds r
      LEFT JOIN amazon_orders o ON o.amazon_order_id = r.amazon_order_id
      WHERE r.refund_date IS NOT NULL
      UNION ALL
      SELECT 'shopify'::text AS channel, t.shopify_order_id::text AS order_id, NULL::text AS sku,
        t.transaction_date AS refund_date, t.amount::numeric AS amount_refunded, NULL::integer AS quantity_refunded,
        so.shipping_country
      FROM shopify_transactions t
      LEFT JOIN shopify_orders so ON so.shopify_order_id = t.shopify_order_id
      WHERE t.kind::text = 'refund'::text AND t.status::text = 'success'::text AND t.transaction_date IS NOT NULL;
    `);
  } catch (e) {
    console.error('[db] VAT schema migration failed:', e.message);
  }
})();

// ─── SALES FORECAST: SCHEMA MIGRATION ───────────────────────────────────
// sku_forecast_config holds the two user-editable overrides the Sales Forecast tab exposes
// per SKU: a manual growth-stage override (auto-classification otherwise picks new/growth/
// mature/plateau/declining) and an end-of-life flag (sell out remaining inventory at the
// current run rate, then stop - no restock assumed). Both are read by the forecasting job,
// not written by it, so a user's choice always survives the next nightly run.
// sales_forecast holds that job's daily per-SKU-per-COUNTRY output - each (sku, country)
// pair is forecast fully independently by sales-forecast-service (its own stage
// classification, outlier stripping, curve fit, and PY/catalog seasonality - see
// pipeline.run()'s own docstring), never blended across countries. country is 'UNKNOWN'
// for a sale whose shipping country wasn't captured by the sync (common on this account's
// Amazon side today) - kept as its own real group rather than dropped. stage_used/
// model_used are recorded per row so the UI can show which model produced a given number
// without re-deriving it.
// sales_forecast_exclusions records which historical dates were stripped as outliers before
// fitting (e.g. a Prime Day spike), purely for UI transparency - not read by the model
// itself. Same (sku, country) independence as sales_forecast - an outlier in one country's
// series says nothing about another country's.
(async function migrateSalesForecastSchema() {
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS sku_forecast_config (
        sku TEXT PRIMARY KEY,
        stage_override TEXT CHECK (stage_override IN ('new','growth','mature','plateau','declining')),
        is_end_of_life BOOLEAN NOT NULL DEFAULT false,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE TABLE IF NOT EXISTS sales_forecast (
        sku TEXT NOT NULL,
        country TEXT NOT NULL DEFAULT 'UNKNOWN',
        forecast_date DATE NOT NULL,
        forecast_revenue NUMERIC(12,2) NOT NULL,
        low_revenue NUMERIC(12,2),
        high_revenue NUMERIC(12,2),
        stage_used TEXT,
        model_used TEXT,
        generated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (sku, country, forecast_date)
      );
      -- Pre-existing deploys created this table before the country column existed - add it
      -- (every existing row backfills to the same 'UNKNOWN' default the column itself now
      -- has, which is exactly correct: that data was never country-split to begin with) and
      -- widen the primary key to match. Idempotent: re-running this against an
      -- already-migrated table just drops and recreates the identical constraint.
      ALTER TABLE sales_forecast ADD COLUMN IF NOT EXISTS country TEXT NOT NULL DEFAULT 'UNKNOWN';
      ALTER TABLE sales_forecast DROP CONSTRAINT IF EXISTS sales_forecast_pkey;
      ALTER TABLE sales_forecast ADD CONSTRAINT sales_forecast_pkey PRIMARY KEY (sku, country, forecast_date);
      CREATE INDEX IF NOT EXISTS idx_sales_forecast_date ON sales_forecast (forecast_date);
      CREATE INDEX IF NOT EXISTS idx_sales_forecast_sku_country ON sales_forecast (sku, country);
      CREATE TABLE IF NOT EXISTS sales_forecast_exclusions (
        sku TEXT NOT NULL,
        country TEXT NOT NULL DEFAULT 'UNKNOWN',
        excluded_date DATE NOT NULL,
        reason TEXT,
        PRIMARY KEY (sku, country, excluded_date)
      );
      ALTER TABLE sales_forecast_exclusions ADD COLUMN IF NOT EXISTS country TEXT NOT NULL DEFAULT 'UNKNOWN';
      ALTER TABLE sales_forecast_exclusions DROP CONSTRAINT IF EXISTS sales_forecast_exclusions_pkey;
      ALTER TABLE sales_forecast_exclusions ADD CONSTRAINT sales_forecast_exclusions_pkey PRIMARY KEY (sku, country, excluded_date);
    `);
  } catch (e) {
    console.error('[db] Sales forecast schema migration failed:', e.message);
  }
})();

// ─── CASH FLOW: SCHEMA MIGRATION ─────────────────────────────────────────
// Single-row table (no natural business key - the GET route below creates the one row on
// first read if it's missing) holding the manual assumptions the Cash Flow tab's projection
// can't derive from synced data alone: how long Amazon/Shopify actually take to pay out,
// supplier payment terms, planned near-term inventory spend, and any other known outflows
// (salaries, rent, etc. - see known_outflows' shape in GET /api/cashflow-assumptions'
// comment). Everything else the projection needs (the sales forecast, historical payout
// ratios, channel mix) is derived live from tables this app already syncs.
(async function migrateCashflowSchema() {
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS cashflow_assumptions (
        id SERIAL PRIMARY KEY,
        known_outflows JSONB,
        minimum_cash_threshold NUMERIC DEFAULT 5000,
        opening_bank_balance NUMERIC DEFAULT 0,
        balance_as_of_date DATE,
        updated_at TIMESTAMPTZ DEFAULT NOW()
      );
      -- supplier_payment_terms_days and planned_spend_30/60/90d were a single global,
      -- manually-guessed outflow bucket - fully superseded by procurement_assumptions
      -- (below), which derives the same thing per parent ASIN from real current stock and
      -- forecasted velocity instead of a guess, with its own per-product lead
      -- time/payment-timing pair. Keeping both was genuinely redundant (and confusing -
      -- two different "when do I pay" answers for the same money). Drop them outright
      -- rather than leave unused columns/UI around.
      ALTER TABLE cashflow_assumptions DROP COLUMN IF EXISTS supplier_payment_terms_days;
      ALTER TABLE cashflow_assumptions DROP COLUMN IF EXISTS planned_spend_30d;
      ALTER TABLE cashflow_assumptions DROP COLUMN IF EXISTS planned_spend_60d;
      ALTER TABLE cashflow_assumptions DROP COLUMN IF EXISTS planned_spend_90d;
      -- amazon_payout_lag_days/shopify_payout_lag_days were a manual guess at a flat
      -- per-day settlement lag - superseded by GET /api/cashflow detecting each channel's
      -- REAL settlement cadence from amazon_payouts.fund_transfer_date/shopify_payouts.
      -- payout_date history and batching revenue into lump-sum inflow events on the actual
      -- (or projected) settlement dates, matching how Amazon/Shopify really pay out
      -- (biweekly lump sums, not a smooth daily trickle) - same "drop the redundant manual
      -- field once a real one exists" reasoning as the columns above.
      ALTER TABLE cashflow_assumptions DROP COLUMN IF EXISTS amazon_payout_lag_days;
      ALTER TABLE cashflow_assumptions DROP COLUMN IF EXISTS shopify_payout_lag_days;
      -- Replenishment assumptions, one row per parent ASIN (variants of one product share
      -- the same manufacturer/shipping lane, so lead time and payment terms are set once
      -- per product, not once per SKU). GET /api/cashflow uses these to simulate when each
      -- child SKU will actually need reordering (from its own current stock + forecasted
      -- velocity) and when the resulting cash leaves - see that route's own comment for the
      -- full reorder-point/order-quantity/payment-timing logic.
      CREATE TABLE IF NOT EXISTS procurement_assumptions (
        parent_asin TEXT PRIMARY KEY,
        procurement_lead_days SMALLINT NOT NULL DEFAULT 90,
        payment_days_after_order SMALLINT NOT NULL DEFAULT 0,
        -- Supplier's minimum order quantity. The Cash Flow simulation sizes every reorder at
        -- max(forecasted demand over the lead time, moq) - below MOQ, demand alone isn't a
        -- placeable order; above it, the order is just sized to demand as before. Default 1
        -- is a no-op floor (every real order is at least 1 unit), so existing/unconfigured
        -- products behave exactly as they did before this column existed.
        moq INTEGER NOT NULL DEFAULT 1,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      ALTER TABLE procurement_assumptions ADD COLUMN IF NOT EXISTS moq INTEGER NOT NULL DEFAULT 1;
      -- Reframe payment timing from "days before arrival" to "days after order placed" -
      -- same [0, procurement_lead_days] range, opposite anchor, easier for a user to answer
      -- directly from their own supplier terms. A straight column rename would silently
      -- reinterpret any already-saved value under the new meaning (a saved "pay 30 days
      -- before arrival" is NOT "pay 30 days after order" unless lead time happens to be
      -- exactly 60 days) - transform the value (new = lead_days - old), not just the name.
      DO $$
      BEGIN
        IF EXISTS (
          SELECT 1 FROM information_schema.columns
          WHERE table_name = 'procurement_assumptions' AND column_name = 'payment_days_before_arrival'
        ) THEN
          ALTER TABLE procurement_assumptions ADD COLUMN IF NOT EXISTS payment_days_after_order SMALLINT;
          UPDATE procurement_assumptions SET payment_days_after_order = procurement_lead_days - payment_days_before_arrival;
          ALTER TABLE procurement_assumptions ALTER COLUMN payment_days_after_order SET NOT NULL;
          ALTER TABLE procurement_assumptions ALTER COLUMN payment_days_after_order SET DEFAULT 0;
          ALTER TABLE procurement_assumptions DROP COLUMN payment_days_before_arrival;
        END IF;
      END $$;
    `);
  } catch (e) {
    console.error('[db] Cash flow schema migration failed:', e.message);
  }
})();

// ─── AI CHAT: SCHEMA MIGRATION ────────────────────────────────────────────
// Conversations/messages for the in-app assistant (see chat.js). content is stored as the
// raw Anthropic content-block JSON (not just extracted text) so a conversation can be
// replayed faithfully on the next turn - tool_use/tool_result blocks included, not just
// what was visibly said. chat_memory is durable, cross-conversation facts the assistant is
// told to consult every turn (kept in its own small table, not buried in a transcript, so
// it can be shown/edited in Settings - see chat.js's remember_fact tool and the memory
// routes). chat_tool_calls is the write-tool audit trail - every tool the assistant runs
// that changes data gets one row here, independent of the conversation transcript.
(async function migrateChatSchema() {
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS chat_conversations (
        id SERIAL PRIMARY KEY,
        title TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE TABLE IF NOT EXISTS chat_messages (
        id SERIAL PRIMARY KEY,
        conversation_id INTEGER NOT NULL REFERENCES chat_conversations(id) ON DELETE CASCADE,
        role TEXT NOT NULL,
        content JSONB NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_chat_messages_conversation ON chat_messages (conversation_id, id);
      CREATE TABLE IF NOT EXISTS chat_memory (
        id SERIAL PRIMARY KEY,
        fact TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE TABLE IF NOT EXISTS chat_tool_calls (
        id SERIAL PRIMARY KEY,
        conversation_id INTEGER REFERENCES chat_conversations(id) ON DELETE SET NULL,
        tool_name TEXT NOT NULL,
        tool_input JSONB,
        is_write BOOLEAN NOT NULL DEFAULT FALSE,
        result_summary TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
  } catch (e) {
    console.error('[db] Chat schema migration failed:', e.message);
  }
})();

// ─── VINE ORDER CLASSIFICATION ──────────────────────────────────────────
// Amazon Vine gives away FBA inventory as free review copies - not real sales, but they
// inflate units-sold/gross-sales figures with no matching revenue if left unclassified.
// There is no SP-API report or feed exposing which orders are Vine (confirmed against
// Amazon's report-type reference - no "Vine" entry exists anywhere in it, and every
// live attempt at a guessed report type came back "Invalid Report Type"), so this can't
// be synced from Amazon directly.
//
// CORRECTED heuristic (was previously unit_price=0 AND promotion_discount=0 - confirmed
// wrong against live data, see below). A real Vine order is recorded at its FULL listed
// price with a promotion_discount that exactly offsets it to net $0 - not a raw $0.00
// unit_price. Verified against four ASINs with known Vine activity: the account's expected
// counts (30, ~29, 9-10 units over the same few days each) matched EXACTLY the
// full-price-fully-discounted lines, clustered in tight bursts (claim waves), while
// EVERY unit_price=0/promotion_discount=0 line turned out to be a same-account order still
// in Amazon's "Pending" status - a temporary pre-ship state where Amazon hasn't posted a
// price yet, unrelated to Vine and not a real $0 sale. That pattern is now excluded outright
// (any correctly-priced order eventually leaves "Pending" and gets picked up as a normal
// paid line - see amazon-spapi-proxy's regular order sync).
//   - unit_price > 0 AND promotion_discount fully offsets it (>= unit_price × quantity,
//     with a 2p tolerance for rounding) - the "100%-off coupon" shape, which is exactly how
//     Amazon represents a Vine giveaway. A genuine partial-discount promo (the common case)
//     never satisfies this, only a full write-off does.
//   - fulfillment_channel = 'AFN' - Vine only ever runs against FBA inventory.
//   - never appears in amazon_order_line_refunds - a genuine refund is a priced order
//     charged in full then reversed later; Vine units are never charged to begin with,
//     so there's nothing to refund.
// Still a heuristic, not a confirmed Amazon-side flag - a legitimate, unrelated 100%-off
// promotion (not Vine) would also match this shape, though none are known on this account.
(async function migrateVineSchema() {
  try {
    await pool.query(`
      CREATE OR REPLACE VIEW v_amazon_vine_order_lines AS
      SELECT
        l.amazon_order_id, l.order_item_id, l.sku, l.asin, l.quantity,
        o.order_date, o.shipping_country
      FROM amazon_order_lines l
      JOIN amazon_orders o ON o.amazon_order_id = l.amazon_order_id
      WHERE o.status <> 'Canceled'
        AND o.fulfillment_channel = 'AFN'
        AND COALESCE(l.unit_price, 0) > 0
        AND COALESCE(l.promotion_discount, 0) >= (l.unit_price * l.quantity) - 0.02
        AND NOT EXISTS (
          SELECT 1 FROM amazon_order_line_refunds r
          WHERE r.amazon_order_id = l.amazon_order_id AND r.sku = l.sku
        );
    `);
  } catch (e) {
    console.error('[db] Vine schema migration failed:', e.message);
  }
})();

// Fetch the account's VAT-registration status once per request - true iff a VAT number is set
// on file (per product decision: presence of a VAT number IS the registration signal, there's
// no separate manually-set toggle). Endpoints use this to decide whether to apply vat_divisor()
// at all; company_country feeds vat_divisor_seller() (see migration above) for fee-side stripping.
async function getVatContext() {
  try {
    const r = await pool.query("SELECT (vat_number IS NOT NULL AND TRIM(vat_number) <> '') AS registered, company_country FROM client_config LIMIT 1");
    return { registered: !!r.rows[0]?.registered, companyCountry: r.rows[0]?.company_country || null };
  } catch { return { registered: false, companyCountry: null }; }
}

// ─── FX HELPERS ──────────────────────────────────────

// Get reporting currency from client_config (cached per request)
async function getReportingCurrency() {
  try {
    const result = await pool.query('SELECT reporting_currency FROM client_config LIMIT 1');
    return result.rows[0]?.reporting_currency || 'GBP';
  } catch { return 'GBP'; }
}

// Get FX rate for a specific date, with fallback to nearest available rate
async function getFxRate(fromCurrency, toCurrency, date) {
  if (fromCurrency === toCurrency) return 1;
  try {
    // Try exact date first, then look backwards up to 7 days (weekends/holidays)
    const result = await pool.query(`
      SELECT rate FROM exchange_rates
      WHERE base_currency = $1 AND target_currency = $2
        AND date <= $3::date
      ORDER BY date DESC LIMIT 1
    `, [fromCurrency, toCurrency, date]);
    return result.rows[0] ? parseFloat(result.rows[0].rate) : 1;
  } catch { return 1; }
}

// Convert an amount from one currency to another on a specific date
async function convertAmount(amount, fromCurrency, toCurrency, date) {
  if (!amount || fromCurrency === toCurrency) return parseFloat(amount || 0);
  const rate = await getFxRate(fromCurrency, toCurrency, date);
  return parseFloat(amount) * rate;
}

// For a date range, get a single representative rate (midpoint date)
// Used for period-level conversions in summary queries
async function getPeriodRate(fromCurrency, toCurrency, dateFrom, dateTo) {
  if (fromCurrency === toCurrency) return 1;
  try {
    const result = await pool.query(`
      SELECT AVG(rate)::numeric(12,6) AS avg_rate FROM exchange_rates
      WHERE base_currency = $1 AND target_currency = $2
        AND date BETWEEN $3::date AND $4::date
    `, [fromCurrency, toCurrency, dateFrom, dateTo]);
    if (result.rows[0]?.avg_rate) return parseFloat(result.rows[0].avg_rate);
    // No synced rate falls inside the range yet - e.g. dateTo is today/a weekend and
    // the ECB source (via the daily FX sync) has nothing newer than last Friday. Fall
    // back to the nearest available rate on/before dateTo instead of silently
    // returning 1, which used to show unconverted GBP figures under a USD/EUR symbol.
    return getFxRate(fromCurrency, toCurrency, dateTo);
  } catch { return 1; }
}

// Currency symbol helper
function currencySymbol(currency) {
  return { GBP: '£', USD: '$', EUR: '€' }[currency] || currency;
}

// ─── API ROUTES ──────────────────────────────────────

// KPI Summary
app.get('/api/summary', async (req, res) => {
  const { from, to, channel = 'all' } = req.query;
  const dateFrom = from || '2020-01-01';
  const dateTo = to || new Date().toISOString().split('T')[0];
  // Amazon orders enriched with v_sku_revenue rollup (gross/net incl. list-price fallback for Pending orders)
  const amazonEnriched = `
    SELECT o.amazon_order_id, o.order_date, o.status,
      o.promotion_discount / vat_divisor(o.shipping_country) AS promotion_discount,
      COALESCE(r.gross_sales, o.gross_revenue) / vat_divisor(o.shipping_country) AS gross_revenue,
      COALESCE(r.net_revenue, o.net_revenue) / vat_divisor(o.shipping_country) AS net_revenue
    FROM amazon_orders o
    LEFT JOIN (
      SELECT order_id, SUM(gross_sales)::numeric(12,2) AS gross_sales, SUM(net_revenue)::numeric(12,2) AS net_revenue
      FROM v_sku_revenue WHERE channel = 'amazon' GROUP BY order_id
    ) r ON r.order_id = o.amazon_order_id
  `;
  // Shopify orders enriched with v_sku_revenue rollup (list price gross, post-discount net)
  const shopifyEnriched = `
    SELECT o.shopify_order_id, o.order_date, o.financial_status,
      o.discount_amount / vat_divisor(o.shipping_country) AS discount_amount,
      COALESCE(r.gross_sales, o.gross_revenue) / vat_divisor(o.shipping_country) AS gross_revenue,
      COALESCE(r.net_revenue, o.net_revenue) / vat_divisor(o.shipping_country) AS net_revenue
    FROM shopify_orders o
    LEFT JOIN (
      SELECT order_id, SUM(gross_sales)::numeric(12,2) AS gross_sales, SUM(net_revenue)::numeric(12,2) AS net_revenue
      FROM v_sku_revenue WHERE channel = 'shopify' GROUP BY order_id
    ) r ON r.order_id = o.shopify_order_id::text
  `;
  try {
    let result;
    if (channel === 'all') {
      result = await pool.query(`
        SELECT COUNT(*)::int AS total_orders, SUM(gross_revenue)::numeric AS gross_revenue, SUM(net_revenue)::numeric AS net_revenue,
          SUM(discount_amount)::numeric AS total_discounts,
          AVG(net_revenue)::numeric AS avg_order_value
        FROM (
          SELECT gross_revenue, net_revenue, discount_amount FROM (${shopifyEnriched}) s
          WHERE order_date::date BETWEEN $1 AND $2 AND financial_status != 'voided'
          UNION ALL
          SELECT gross_revenue, net_revenue, promotion_discount AS discount_amount
          FROM (${amazonEnriched}) a
          WHERE order_date::date BETWEEN $1 AND $2 AND status != 'Canceled'
        ) combined
      `, [dateFrom, dateTo]);
    } else if (channel === 'amazon') {
      result = await pool.query(`
        SELECT COUNT(*)::int AS total_orders, SUM(gross_revenue)::numeric AS gross_revenue, SUM(net_revenue)::numeric AS net_revenue,
          SUM(promotion_discount)::numeric AS total_discounts,
          AVG(net_revenue)::numeric AS avg_order_value
        FROM (${amazonEnriched}) a WHERE order_date::date BETWEEN $1 AND $2 AND status != 'Canceled'
      `, [dateFrom, dateTo]);
    } else {
      result = await pool.query(`
        SELECT COUNT(*)::int AS total_orders, SUM(gross_revenue)::numeric AS gross_revenue, SUM(net_revenue)::numeric AS net_revenue,
          SUM(discount_amount)::numeric AS total_discounts,
          AVG(net_revenue)::numeric AS avg_order_value
        FROM (${shopifyEnriched}) s WHERE order_date::date BETWEEN $1 AND $2 AND financial_status != 'voided'
      `, [dateFrom, dateTo]);
    }
    const row = result.rows[0];

    // Refunds attributed by refund_date (not order_date) — independent of the order population above
    let refundResult;
    if (channel === 'amazon' || channel === 'shopify') {
      refundResult = await pool.query(`
        SELECT COALESCE(SUM(amount_refunded / vat_divisor(shipping_country)), 0)::numeric AS total_refunded, COUNT(*)::int AS refund_count
        FROM v_refunds_by_date WHERE channel = $1 AND refund_date::date BETWEEN $2 AND $3
      `, [channel, dateFrom, dateTo]);
    } else {
      refundResult = await pool.query(`
        SELECT COALESCE(SUM(amount_refunded / vat_divisor(shipping_country)), 0)::numeric AS total_refunded, COUNT(*)::int AS refund_count
        FROM v_refunds_by_date WHERE refund_date::date BETWEEN $1 AND $2
      `, [dateFrom, dateTo]);
    }
    const refundRow = refundResult.rows[0];

    // COGS for the period — sum all orders' COGS using date-matched cogs_entries
    const cogsResult = await pool.query(`
      SELECT
        COALESCE(SUM(aol.quantity * COALESCE(ce.unit_cogs, sp.unit_cogs, 0)), 0)::numeric AS total_cogs,
        COALESCE(SUM((COALESCE(aol.fee_fba_fulfillment,0) + COALESCE(aol.fee_commission,0) +
          COALESCE(aol.fee_fixed_closing,0) + COALESCE(aol.fee_variable_closing,0) +
          COALESCE(aol.fee_digital_services,0)) / vat_divisor_seller()), 0)::numeric AS total_fees
      FROM amazon_order_lines aol
      JOIN amazon_orders ao ON ao.amazon_order_id = aol.amazon_order_id
      LEFT JOIN sku_parameters sp ON sp.sku = aol.sku
      LEFT JOIN LATERAL (
        -- unit_cogs is entered in cogs_entries.cogs_currency (GBP/USD/EUR); revenue figures
        -- are all GBP, so convert here at the exchange rate on the order date before this
        -- value is combined with anything GBP-denominated. No-op when currency is already GBP.
        SELECT ce0.unit_cogs * COALESCE(fx.rate, 1) AS unit_cogs
        FROM cogs_entries ce0
        LEFT JOIN LATERAL (
          SELECT rate FROM exchange_rates
          WHERE base_currency = ce0.cogs_currency AND target_currency = 'GBP'
            AND date <= ao.order_date::date
          ORDER BY date DESC LIMIT 1
        ) fx ON ce0.cogs_currency IS DISTINCT FROM 'GBP'
        WHERE ce0.sku = aol.sku AND ce0.effective_from <= ao.order_date::date
          AND (ce0.effective_to IS NULL OR ce0.effective_to >= ao.order_date::date)
        ORDER BY ce0.effective_from DESC LIMIT 1
      ) ce ON true
      WHERE ao.order_date::date BETWEEN $1 AND $2 AND ao.status != 'Canceled'
      UNION ALL
      SELECT
        COALESCE(SUM(sol.quantity * COALESCE(ce.unit_cogs, sp.unit_cogs, 0)), 0)::numeric AS total_cogs,
        0::numeric AS total_fees
      FROM shopify_order_lines sol
      LEFT JOIN sku_parameters sp ON sp.sku = sol.sku
      LEFT JOIN LATERAL (
        SELECT ce0.unit_cogs * COALESCE(fx.rate, 1) AS unit_cogs
        FROM cogs_entries ce0
        LEFT JOIN LATERAL (
          SELECT rate FROM exchange_rates
          WHERE base_currency = ce0.cogs_currency AND target_currency = 'GBP'
            AND date <= sol.order_date::date
          ORDER BY date DESC LIMIT 1
        ) fx ON ce0.cogs_currency IS DISTINCT FROM 'GBP'
        WHERE ce0.sku = sol.sku AND ce0.effective_from <= sol.order_date::date
          AND (ce0.effective_to IS NULL OR ce0.effective_to >= sol.order_date::date)
        ORDER BY ce0.effective_from DESC LIMIT 1
      ) ce ON true
      WHERE sol.order_date::date BETWEEN $1 AND $2
    `, [dateFrom, dateTo]);
    const totalCogs = cogsResult.rows.reduce((s, r) => s + parseFloat(r.total_cogs || 0), 0);
    const totalFees = cogsResult.rows.reduce((s, r) => s + parseFloat(r.total_fees || 0), 0);

    // FX conversion — apply period average rate (GBP → reporting currency)
    const reportingCurrency = await getReportingCurrency();
    const fxRate = await getPeriodRate('GBP', reportingCurrency, dateFrom, dateTo);
    const fx = (n) => ((parseFloat(n) || 0) * fxRate).toFixed(2);

    const netRevenue = parseFloat(row.net_revenue || 0) - parseFloat(refundRow.total_refunded || 0);
    const grossProfit = netRevenue - totalCogs - totalFees;
    const grossMarginPct = netRevenue > 0 ? (grossProfit / netRevenue * 100) : 0;

    res.json({
      ...row,
      gross_revenue:    fx(row.gross_revenue),
      net_revenue:      fx(netRevenue),
      total_discounts:  fx(row.total_discounts),
      avg_order_value:  fx(row.avg_order_value),
      total_refunded:   fx(refundRow.total_refunded),
      total_cogs:       fx(totalCogs),
      gross_profit:     fx(grossProfit),
      gross_margin_pct: grossMarginPct.toFixed(1),
      refund_count:     refundRow.refund_count,
      refund_rate:      row.total_orders > 0 ? ((refundRow.refund_count / row.total_orders) * 100).toFixed(1) : 0,
      reporting_currency: reportingCurrency,
      currency_symbol:  currencySymbol(reportingCurrency),
    });
  } catch (err) { console.error(err); res.status(500).json({ error: err.message }); }
});

// Revenue over time
app.get('/api/revenue-trend', async (req, res) => {
  const { from, to, period, channel = 'all' } = req.query;
  const dateFrom = from || '2020-01-01';
  const dateTo = to || new Date().toISOString().split('T')[0];
  const trunc = period === 'week' ? 'week' : period === 'month' ? 'month' : period === 'year' ? 'year' : 'day';
  const amazonEnriched = `
    SELECT o.order_date,
      COALESCE(r.gross_sales, o.gross_revenue) / vat_divisor(o.shipping_country) AS gross_revenue,
      COALESCE(r.net_revenue, o.net_revenue) / vat_divisor(o.shipping_country) AS net_revenue,
      o.status
    FROM amazon_orders o
    LEFT JOIN (
      SELECT order_id, SUM(gross_sales)::numeric(12,2) AS gross_sales, SUM(net_revenue)::numeric(12,2) AS net_revenue
      FROM v_sku_revenue WHERE channel = 'amazon' GROUP BY order_id
    ) r ON r.order_id = o.amazon_order_id
  `;
  try {
    let result;
    if (channel === 'all') {
      result = await pool.query(`
        SELECT GREATEST(DATE_TRUNC($1, order_date), $2::date)::date AS period, SUM(gross_revenue)::numeric AS gross_revenue,
          SUM(net_revenue)::numeric AS net_revenue, COUNT(*)::int AS orders
        FROM (
          SELECT order_date, gross_revenue / vat_divisor(shipping_country) AS gross_revenue, net_revenue / vat_divisor(shipping_country) AS net_revenue FROM shopify_orders
          WHERE order_date::date BETWEEN $2 AND $3 AND financial_status != 'voided'
          UNION ALL
          SELECT order_date, gross_revenue, net_revenue FROM (${amazonEnriched}) a
          WHERE order_date::date BETWEEN $2 AND $3 AND status != 'Canceled'
        ) combined GROUP BY 1 ORDER BY 1
      `, [trunc, dateFrom, dateTo]);
    } else if (channel === 'amazon') {
      result = await pool.query(`
        SELECT GREATEST(DATE_TRUNC($1, order_date), $2::date)::date AS period, SUM(gross_revenue)::numeric AS gross_revenue,
          SUM(net_revenue)::numeric AS net_revenue, COUNT(*)::int AS orders
        FROM (${amazonEnriched}) a WHERE order_date::date BETWEEN $2 AND $3 AND status != 'Canceled'
        GROUP BY 1 ORDER BY 1
      `, [trunc, dateFrom, dateTo]);
    } else {
      result = await pool.query(`
        SELECT GREATEST(DATE_TRUNC($1, order_date), $2::date)::date AS period, SUM(gross_revenue / vat_divisor(shipping_country))::numeric AS gross_revenue,
          SUM(net_revenue / vat_divisor(shipping_country))::numeric AS net_revenue, COUNT(*)::int AS orders
        FROM shopify_orders WHERE order_date::date BETWEEN $2 AND $3 AND financial_status != 'voided'
        GROUP BY 1 ORDER BY 1
      `, [trunc, dateFrom, dateTo]);
    }

    // Refunds attributed by refund_date, grouped to the same period granularity,
    // subtracted from net_revenue (same logic as /api/summary).
    let refundResult;
    if (channel === 'amazon' || channel === 'shopify') {
      refundResult = await pool.query(`
        SELECT GREATEST(DATE_TRUNC($1, refund_date), $3::date)::date AS period, COALESCE(SUM(amount_refunded / vat_divisor(shipping_country)), 0)::numeric AS total_refunded
        FROM v_refunds_by_date WHERE channel = $2 AND refund_date::date BETWEEN $3 AND $4
        GROUP BY 1
      `, [trunc, channel, dateFrom, dateTo]);
    } else {
      refundResult = await pool.query(`
        SELECT GREATEST(DATE_TRUNC($1, refund_date), $2::date)::date AS period, COALESCE(SUM(amount_refunded / vat_divisor(shipping_country)), 0)::numeric AS total_refunded
        FROM v_refunds_by_date WHERE refund_date::date BETWEEN $2 AND $3
        GROUP BY 1
      `, [trunc, dateFrom, dateTo]);
    }
    const refundsByPeriod = {};
    for (const r of refundResult.rows) {
      refundsByPeriod[r.period.toISOString().split('T')[0]] = parseFloat(r.total_refunded || 0);
    }

    // FX conversion — use period average rate
    const reportingCurrency = await getReportingCurrency();
    const fxRate = await getPeriodRate('GBP', reportingCurrency, dateFrom, dateTo);

    const rows = result.rows.map(r => {
      const key = r.period.toISOString().split('T')[0];
      const refunds = refundsByPeriod[key] || 0;
      const netRevenue = parseFloat(r.net_revenue || 0) - refunds;
      return {
        ...r,
        gross_revenue: (parseFloat(r.gross_revenue || 0) * fxRate).toFixed(2),
        net_revenue:   (netRevenue * fxRate).toFixed(2),
        refunds:       (refunds * fxRate).toFixed(2),
      };
    });
    res.json(rows);
  } catch (err) { console.error(err); res.status(500).json({ error: err.message }); }
});

// Gateway / Payout split
app.get('/api/gateway-split', async (req, res) => {
  const { from, to, channel = 'all' } = req.query;
  const dateFrom = from || '2020-01-01';
  const dateTo = to || new Date().toISOString().split('T')[0];
  // Amazon: net_transfer from amazon_payouts by fund_transfer_date (actual payout)
  // Shopify: net_revenue from shopify_orders by order_date (order revenue)
  try {
    let result;
    if (channel === 'amazon') {
      result = await pool.query(`
        SELECT 'Amazon Payout' AS gateway, COUNT(*)::int AS orders, SUM(net_transfer)::numeric AS revenue
        FROM amazon_payouts
        WHERE fund_transfer_date::date BETWEEN $1 AND $2
        AND net_transfer != 0
      `, [dateFrom, dateTo]);
    } else if (channel === 'all') {
      result = await pool.query(`
        SELECT gateway, SUM(orders)::int AS orders, SUM(revenue)::numeric AS revenue FROM (
          SELECT gateway, COUNT(*)::int AS orders, SUM(net_revenue / vat_divisor(shipping_country))::numeric AS revenue
          FROM shopify_orders WHERE order_date::date BETWEEN $1 AND $2 AND financial_status != 'voided'
          GROUP BY gateway
          UNION ALL
          -- amazon_payouts is a settlement batch, not order-level - no shipping_country to key
          -- VAT stripping off, so left unstripped here (known gap - see PR notes).
          SELECT 'Amazon Payout' AS gateway, COUNT(*)::int AS orders, SUM(net_transfer)::numeric AS revenue
          FROM amazon_payouts
          WHERE fund_transfer_date::date BETWEEN $1 AND $2
          AND net_transfer != 0
        ) combined GROUP BY gateway ORDER BY revenue DESC
      `, [dateFrom, dateTo]);
    } else {
      result = await pool.query(`
        SELECT gateway, COUNT(*)::int AS orders, SUM(net_revenue / vat_divisor(shipping_country))::numeric AS revenue
        FROM shopify_orders WHERE order_date::date BETWEEN $1 AND $2 AND financial_status != 'voided'
        GROUP BY gateway ORDER BY revenue DESC
      `, [dateFrom, dateTo]);
    }

    // FX conversion — use period average rate (GBP → reporting currency)
    const reportingCurrency = await getReportingCurrency();
    const fxRate = await getPeriodRate('GBP', reportingCurrency, dateFrom, dateTo);
    const rows = result.rows.map(r => ({ ...r, revenue: (parseFloat(r.revenue || 0) * fxRate).toFixed(2) }));
    res.json(rows);
  } catch (err) { console.error(err); res.status(500).json({ error: err.message }); }
});

// Gateway trend over time
app.get('/api/gateway-trend', async (req, res) => {
  const { from, to, period, channel = 'all' } = req.query;
  const dateFrom = from || '2020-01-01';
  const dateTo = to || new Date().toISOString().split('T')[0];
  const trunc = period === 'week' ? 'week' : period === 'month' ? 'month' : period === 'year' ? 'year' : 'day';
  try {
    let result;
    if (channel === 'amazon') {
      result = await pool.query(`
        SELECT GREATEST(DATE_TRUNC($1, fund_transfer_date), $2::date)::date AS period, 'Amazon Payout' AS gateway, SUM(net_transfer)::numeric AS revenue
        FROM amazon_payouts
        WHERE fund_transfer_date::date BETWEEN $2 AND $3 AND net_transfer != 0
        GROUP BY 1 ORDER BY 1
      `, [trunc, dateFrom, dateTo]);
    } else if (channel === 'all') {
      result = await pool.query(`
        SELECT period, gateway, SUM(revenue)::numeric AS revenue FROM (
          SELECT GREATEST(DATE_TRUNC($1, order_date), $2::date)::date AS period, gateway, net_revenue / vat_divisor(shipping_country) AS revenue FROM shopify_orders
          WHERE order_date::date BETWEEN $2 AND $3 AND financial_status != 'voided'
          UNION ALL
          SELECT GREATEST(DATE_TRUNC($1, fund_transfer_date), $2::date)::date AS period, 'Amazon Payout' AS gateway, net_transfer AS revenue
          FROM amazon_payouts
          WHERE fund_transfer_date::date BETWEEN $2 AND $3 AND net_transfer != 0
        ) combined GROUP BY 1, 2 ORDER BY 1, 2
      `, [trunc, dateFrom, dateTo]);
    } else {
      result = await pool.query(`
        SELECT GREATEST(DATE_TRUNC($1, order_date), $2::date)::date AS period, gateway, SUM(net_revenue / vat_divisor(shipping_country))::numeric AS revenue
        FROM shopify_orders WHERE order_date::date BETWEEN $2 AND $3 AND financial_status != 'voided'
        GROUP BY 1, 2 ORDER BY 1, 2
      `, [trunc, dateFrom, dateTo]);
    }

    // FX conversion — use period average rate (GBP → reporting currency)
    const reportingCurrency = await getReportingCurrency();
    const fxRate = await getPeriodRate('GBP', reportingCurrency, dateFrom, dateTo);
    const rows = result.rows.map(r => ({ ...r, revenue: (parseFloat(r.revenue || 0) * fxRate).toFixed(2) }));
    res.json(rows);
  } catch (err) { console.error(err); res.status(500).json({ error: err.message }); }
});

// Shopify fees
// NOTE on VAT: shopify_payouts is a payout-batch summary with no order-level join, so there's
// no shipping_country to key sales-side VAT stripping off (same structural gap as amazon_payouts
// in /api/gateway-split above). fees IS fee-side and gets vat_divisor_seller() since that's a
// single account-wide rate with no country dependency; gross_sales/refunds/net_payouts are left
// unstripped pending a schema change to link payouts back to orders.
app.get('/api/fees', async (req, res) => {
  const { from, to } = req.query;
  const dateFrom = from || '2020-01-01';
  const dateTo = to || new Date().toISOString().split('T')[0];
  try {
    const result = await pool.query(`
      SELECT SUM(fees / vat_divisor_seller())::numeric AS total_fees, SUM(charges_gross)::numeric AS gross_sales,
        SUM(refunds)::numeric AS total_refunds, SUM(amount)::numeric AS net_payouts
      FROM shopify_payouts WHERE payout_date BETWEEN $1 AND $2 AND status = 'paid'
    `, [dateFrom, dateTo]);
    res.json(result.rows[0]);
  } catch (err) { console.error(err); res.status(500).json({ error: err.message }); }
});

// Recent orders
app.get('/api/recent-orders', async (req, res) => {
  const { limit, channel = 'all' } = req.query;
  // Order-level rollup of v_sku_revenue for Amazon, so gross/net reflect
  // the SKU-level gross-to-net bridge (incl. list-price fallback for Pending orders)
  const amazonRevenueRollup = `
    SELECT order_id, SUM(gross_sales)::numeric(12,2) AS gross_sales, SUM(net_revenue)::numeric(12,2) AS net_revenue,
      BOOL_OR(is_estimated_price) AS is_estimated_price
    FROM v_sku_revenue WHERE channel = 'amazon' GROUP BY order_id
  `;
  try {
    let result;
    if (channel === 'amazon') {
      result = await pool.query(`
        SELECT o.amazon_order_id AS shopify_order_number, o.order_date, o.status AS financial_status,
          o.fulfillment_channel AS fulfillment_status, COALESCE(r.gross_sales, o.gross_revenue) / vat_divisor(o.shipping_country) AS gross_revenue,
          COALESCE(r.net_revenue, o.net_revenue) / vat_divisor(o.shipping_country) AS net_revenue, COALESCE(o.total_refunded, 0) / vat_divisor(o.shipping_country) AS total_refunded,
          'Amazon' AS gateway, o.shipping_country, 'amazon' AS channel, COALESCE(r.is_estimated_price, false) AS is_estimated_price
        FROM amazon_orders o
        LEFT JOIN (${amazonRevenueRollup}) r ON r.order_id = o.amazon_order_id
        WHERE o.status != 'Canceled' ORDER BY o.order_date DESC LIMIT $1
      `, [limit || 10]);
    } else if (channel === 'all') {
      result = await pool.query(`
        SELECT * FROM (
          SELECT shopify_order_number::text AS shopify_order_number, order_date, financial_status, fulfillment_status,
            gross_revenue / vat_divisor(shipping_country) AS gross_revenue, net_revenue / vat_divisor(shipping_country) AS net_revenue,
            total_refunded / vat_divisor(shipping_country) AS total_refunded, gateway, shipping_country, 'shopify' AS channel, false AS is_estimated_price
          FROM shopify_orders WHERE financial_status != 'voided'
          UNION ALL
          SELECT o.amazon_order_id, o.order_date, o.status AS financial_status, o.fulfillment_channel AS fulfillment_status,
            COALESCE(r.gross_sales, o.gross_revenue) / vat_divisor(o.shipping_country) AS gross_revenue, COALESCE(r.net_revenue, o.net_revenue) / vat_divisor(o.shipping_country) AS net_revenue,
            COALESCE(o.total_refunded, 0) / vat_divisor(o.shipping_country) AS total_refunded, 'Amazon' AS gateway, o.shipping_country, 'amazon' AS channel,
            COALESCE(r.is_estimated_price, false) AS is_estimated_price
          FROM amazon_orders o
          LEFT JOIN (${amazonRevenueRollup}) r ON r.order_id = o.amazon_order_id
          WHERE o.status != 'Canceled'
        ) combined ORDER BY order_date DESC LIMIT $1
      `, [limit || 10]);
    } else {
      result = await pool.query(`
        SELECT shopify_order_number, order_date, financial_status, fulfillment_status,
          gross_revenue / vat_divisor(shipping_country) AS gross_revenue, net_revenue / vat_divisor(shipping_country) AS net_revenue,
          total_refunded / vat_divisor(shipping_country) AS total_refunded, gateway, shipping_country, 'shopify' AS channel, false AS is_estimated_price
        FROM shopify_orders WHERE financial_status != 'voided' ORDER BY order_date DESC LIMIT $1
      `, [limit || 10]);
    }

    // FX conversion — same period-average-rate pattern as every other revenue endpoint
    const reportingCurrency = await getReportingCurrency();
    const dateFrom = result.rows.length ? result.rows[result.rows.length - 1].order_date : new Date().toISOString().split('T')[0];
    const dateTo = result.rows.length ? result.rows[0].order_date : new Date().toISOString().split('T')[0];
    const fxRate = await getPeriodRate('GBP', reportingCurrency, dateFrom, dateTo);
    const rows = result.rows.map(r => ({
      ...r,
      gross_revenue: (parseFloat(r.gross_revenue || 0) * fxRate).toFixed(2),
      net_revenue: (parseFloat(r.net_revenue || 0) * fxRate).toFixed(2),
      total_refunded: (parseFloat(r.total_refunded || 0) * fxRate).toFixed(2),
    }));
    res.json(rows);
  } catch (err) { console.error(err); res.status(500).json({ error: err.message }); }
});

// Refunds attributed by the date the refund was posted (not order date)
app.get('/api/refunds-by-date', async (req, res) => {
  const { from, to, channel = 'all', limit } = req.query;
  const dateFrom = from || '2020-01-01';
  const dateTo = to || new Date().toISOString().split('T')[0];
  try {
    let result;
    if (channel === 'amazon' || channel === 'shopify') {
      result = await pool.query(`
        SELECT channel, order_id, sku, refund_date, amount_refunded / vat_divisor(shipping_country) AS amount_refunded, quantity_refunded
        FROM v_refunds_by_date
        WHERE channel = $1 AND refund_date::date BETWEEN $2 AND $3
        ORDER BY refund_date DESC LIMIT $4
      `, [channel, dateFrom, dateTo, limit || 20]);
    } else {
      result = await pool.query(`
        SELECT channel, order_id, sku, refund_date, amount_refunded / vat_divisor(shipping_country) AS amount_refunded, quantity_refunded
        FROM v_refunds_by_date
        WHERE refund_date::date BETWEEN $1 AND $2
        ORDER BY refund_date DESC LIMIT $3
      `, [dateFrom, dateTo, limit || 20]);
    }
    res.json(result.rows);
  } catch (err) { console.error(err); res.status(500).json({ error: err.message }); }
});


// Sales by country — order-line level aggregation across all SKUs, for the Sales Summary world map.
// Also pulls fees/COGS (for gross margin %) and refunds (for refund %) per country, for the map's
// hover tooltip — same flat-COGS approach as /api/product-breakdown/countries, just without a SKU filter.
app.get('/api/sales-by-country', async (req, res) => {
  const { from, to, channel = 'all' } = req.query;
  const dateFrom = from || '2020-01-01';
  const dateTo = to || new Date().toISOString().split('T')[0];
  try {
    let result;
    if (channel === 'shopify') {
      result = await pool.query(`
        SELECT
          COALESCE(so.shipping_country, 'Unknown') AS country,
          SUM(sol.quantity)::int AS units_sold,
          SUM((sol.unit_price * sol.quantity) / vat_divisor(so.shipping_country))::numeric(12,2) AS gross_sales,
          SUM(((sol.unit_price - sol.discount_per_unit) * sol.quantity) / vat_divisor(so.shipping_country))::numeric(12,2) AS net_revenue,
          0::numeric AS total_fees,
          SUM(sol.quantity * COALESCE(ce.unit_cogs, sp.unit_cogs, 0))::numeric(12,2) AS total_cogs
        FROM shopify_order_lines sol
        JOIN shopify_orders so ON so.shopify_order_id = sol.shopify_order_id
        LEFT JOIN sku_parameters sp ON sp.sku = sol.sku
        LEFT JOIN LATERAL (
          SELECT ce0.unit_cogs * COALESCE(fx.rate, 1) AS unit_cogs
          FROM cogs_entries ce0
          LEFT JOIN LATERAL (
            SELECT rate FROM exchange_rates
            WHERE base_currency = ce0.cogs_currency AND target_currency = 'GBP'
              AND date <= sol.order_date::date
            ORDER BY date DESC LIMIT 1
          ) fx ON ce0.cogs_currency IS DISTINCT FROM 'GBP'
          WHERE ce0.sku = sol.sku AND ce0.effective_from <= sol.order_date::date
            AND (ce0.effective_to IS NULL OR ce0.effective_to >= sol.order_date::date)
          ORDER BY ce0.effective_from DESC LIMIT 1
        ) ce ON true
        WHERE sol.order_date::date BETWEEN $1 AND $2
        GROUP BY 1
      `, [dateFrom, dateTo]);
    } else if (channel === 'amazon') {
      result = await pool.query(`
        SELECT
          COALESCE(ao.shipping_country, 'Unknown') AS country,
          SUM(aol.quantity)::int AS units_sold,
          SUM(((COALESCE(NULLIF(aol.unit_price,0), lp.last_price, 0) * aol.quantity) + COALESCE(aol.shipping_price,0)) / vat_divisor(ao.shipping_country))::numeric(12,2) AS gross_sales,
          SUM((((COALESCE(NULLIF(aol.unit_price,0), lp.last_price, 0) * aol.quantity) + COALESCE(aol.shipping_price,0)) - COALESCE(aol.promotion_discount,0)) / vat_divisor(ao.shipping_country))::numeric(12,2) AS net_revenue,
          SUM((COALESCE(aol.fee_fba_fulfillment,0) + COALESCE(aol.fee_commission,0) + COALESCE(aol.fee_digital_services,0) + COALESCE(aol.fee_fixed_closing,0)) / vat_divisor_seller())::numeric(12,2) AS total_fees,
          SUM(aol.quantity * COALESCE(ce.unit_cogs, sp.unit_cogs, 0))::numeric(12,2) AS total_cogs
        FROM amazon_order_lines aol
        JOIN amazon_orders ao ON ao.amazon_order_id = aol.amazon_order_id
        LEFT JOIN v_sku_last_price lp ON lp.sku = aol.sku
        LEFT JOIN sku_parameters sp ON sp.sku = aol.sku
        LEFT JOIN LATERAL (
          SELECT ce0.unit_cogs * COALESCE(fx.rate, 1) AS unit_cogs
          FROM cogs_entries ce0
          LEFT JOIN LATERAL (
            SELECT rate FROM exchange_rates
            WHERE base_currency = ce0.cogs_currency AND target_currency = 'GBP'
              AND date <= ao.order_date::date
            ORDER BY date DESC LIMIT 1
          ) fx ON ce0.cogs_currency IS DISTINCT FROM 'GBP'
          WHERE ce0.sku = aol.sku AND ce0.effective_from <= ao.order_date::date
            AND (ce0.effective_to IS NULL OR ce0.effective_to >= ao.order_date::date)
          ORDER BY ce0.effective_from DESC LIMIT 1
        ) ce ON true
        WHERE ao.order_date::date BETWEEN $1 AND $2 AND ao.status != 'Canceled'
        GROUP BY 1
      `, [dateFrom, dateTo]);
    } else {
      result = await pool.query(`
        SELECT country,
          SUM(units_sold)::int AS units_sold,
          SUM(gross_sales)::numeric(12,2) AS gross_sales,
          SUM(net_revenue)::numeric(12,2) AS net_revenue,
          SUM(total_fees)::numeric(12,2) AS total_fees,
          SUM(total_cogs)::numeric(12,2) AS total_cogs
        FROM (
          SELECT COALESCE(so.shipping_country, 'Unknown') AS country,
            sol.quantity AS units_sold,
            (sol.unit_price * sol.quantity) / vat_divisor(so.shipping_country) AS gross_sales,
            ((sol.unit_price - sol.discount_per_unit) * sol.quantity) / vat_divisor(so.shipping_country) AS net_revenue,
            0 AS total_fees,
            (sol.quantity * COALESCE(ce.unit_cogs, sp.unit_cogs, 0)) AS total_cogs
          FROM shopify_order_lines sol
          JOIN shopify_orders so ON so.shopify_order_id = sol.shopify_order_id
          LEFT JOIN sku_parameters sp ON sp.sku = sol.sku
          LEFT JOIN LATERAL (
            SELECT ce0.unit_cogs * COALESCE(fx.rate, 1) AS unit_cogs
            FROM cogs_entries ce0
            LEFT JOIN LATERAL (
              SELECT rate FROM exchange_rates
              WHERE base_currency = ce0.cogs_currency AND target_currency = 'GBP'
                AND date <= sol.order_date::date
              ORDER BY date DESC LIMIT 1
            ) fx ON ce0.cogs_currency IS DISTINCT FROM 'GBP'
            WHERE ce0.sku = sol.sku AND ce0.effective_from <= sol.order_date::date
              AND (ce0.effective_to IS NULL OR ce0.effective_to >= sol.order_date::date)
            ORDER BY ce0.effective_from DESC LIMIT 1
          ) ce ON true
          WHERE sol.order_date::date BETWEEN $1 AND $2
          UNION ALL
          SELECT COALESCE(ao.shipping_country, 'Unknown') AS country,
            aol.quantity AS units_sold,
            ((COALESCE(NULLIF(aol.unit_price,0), lp.last_price, 0) * aol.quantity) + COALESCE(aol.shipping_price,0)) / vat_divisor(ao.shipping_country) AS gross_sales,
            (((COALESCE(NULLIF(aol.unit_price,0), lp.last_price, 0) * aol.quantity) + COALESCE(aol.shipping_price,0)) - COALESCE(aol.promotion_discount,0)) / vat_divisor(ao.shipping_country) AS net_revenue,
            (COALESCE(aol.fee_fba_fulfillment,0) + COALESCE(aol.fee_commission,0) + COALESCE(aol.fee_digital_services,0) + COALESCE(aol.fee_fixed_closing,0)) / vat_divisor_seller() AS total_fees,
            (aol.quantity * COALESCE(ce.unit_cogs, sp.unit_cogs, 0)) AS total_cogs
          FROM amazon_order_lines aol
          JOIN amazon_orders ao ON ao.amazon_order_id = aol.amazon_order_id
          LEFT JOIN v_sku_last_price lp ON lp.sku = aol.sku
          LEFT JOIN sku_parameters sp ON sp.sku = aol.sku
          LEFT JOIN LATERAL (
            SELECT ce0.unit_cogs * COALESCE(fx.rate, 1) AS unit_cogs
            FROM cogs_entries ce0
            LEFT JOIN LATERAL (
              SELECT rate FROM exchange_rates
              WHERE base_currency = ce0.cogs_currency AND target_currency = 'GBP'
                AND date <= ao.order_date::date
              ORDER BY date DESC LIMIT 1
            ) fx ON ce0.cogs_currency IS DISTINCT FROM 'GBP'
            WHERE ce0.sku = aol.sku AND ce0.effective_from <= ao.order_date::date
              AND (ce0.effective_to IS NULL OR ce0.effective_to >= ao.order_date::date)
            ORDER BY ce0.effective_from DESC LIMIT 1
          ) ce ON true
          WHERE ao.order_date::date BETWEEN $1 AND $2 AND ao.status != 'Canceled'
        ) combined
        GROUP BY country
      `, [dateFrom, dateTo]);
    }

    // Refunds attributed by refund_date, joined back to the order's shipping_country
    let refundResult;
    if (channel === 'amazon' || channel === 'shopify') {
      refundResult = await pool.query(channel === 'amazon' ? `
        SELECT COALESCE(ao.shipping_country, 'Unknown') AS country, SUM(v.amount_refunded / vat_divisor(ao.shipping_country))::numeric AS total_refunded
        FROM v_refunds_by_date v JOIN amazon_orders ao ON ao.amazon_order_id = v.order_id
        WHERE v.channel = 'amazon' AND v.refund_date::date BETWEEN $1 AND $2
        GROUP BY 1
      ` : `
        SELECT COALESCE(so.shipping_country, 'Unknown') AS country, SUM(v.amount_refunded / vat_divisor(so.shipping_country))::numeric AS total_refunded
        FROM v_refunds_by_date v JOIN shopify_orders so ON so.shopify_order_id::text = v.order_id
        WHERE v.channel = 'shopify' AND v.refund_date::date BETWEEN $1 AND $2
        GROUP BY 1
      `, [dateFrom, dateTo]);
    } else {
      refundResult = await pool.query(`
        SELECT country, SUM(total_refunded)::numeric AS total_refunded FROM (
          SELECT COALESCE(ao.shipping_country, 'Unknown') AS country, v.amount_refunded / vat_divisor(ao.shipping_country) AS total_refunded
          FROM v_refunds_by_date v JOIN amazon_orders ao ON ao.amazon_order_id = v.order_id
          WHERE v.channel = 'amazon' AND v.refund_date::date BETWEEN $1 AND $2
          UNION ALL
          SELECT COALESCE(so.shipping_country, 'Unknown') AS country, v.amount_refunded / vat_divisor(so.shipping_country) AS total_refunded
          FROM v_refunds_by_date v JOIN shopify_orders so ON so.shopify_order_id::text = v.order_id
          WHERE v.channel = 'shopify' AND v.refund_date::date BETWEEN $1 AND $2
        ) combined GROUP BY country
      `, [dateFrom, dateTo]);
    }
    const refundsByCountry = {};
    for (const r of refundResult.rows) refundsByCountry[r.country] = parseFloat(r.total_refunded || 0);

    const reportingCurrency = await getReportingCurrency();
    const fxRate = await getPeriodRate('GBP', reportingCurrency, dateFrom, dateTo);
    const totalGross = result.rows.reduce((s, r) => s + parseFloat(r.gross_sales || 0), 0) * fxRate;

    const rows = result.rows.map(r => {
      const gross = parseFloat(r.gross_sales || 0) * fxRate;
      const netBeforeRefunds = parseFloat(r.net_revenue || 0) * fxRate;
      const refunded = (refundsByCountry[r.country] || 0) * fxRate;
      const netSales = netBeforeRefunds - refunded;
      const fees = parseFloat(r.total_fees || 0) * fxRate;
      const cogs = parseFloat(r.total_cogs || 0) * fxRate;
      const grossMargin = netSales - fees - cogs;
      // Divide by net sales normally, but fall back to gross sales when refunds have driven net
      // to zero/negative — otherwise a heavily-refunded country would silently show "0%" margin
      // instead of the real (likely negative) figure.
      const marginBase = netSales > 0 ? netSales : gross;
      const marginPct = marginBase > 0 ? (grossMargin / marginBase * 100) : 0;
      const refundPct = gross > 0 ? (refunded / gross * 100) : 0;
      return {
        country: r.country,
        units_sold: parseInt(r.units_sold || 0, 10),
        gross_sales: gross.toFixed(2),
        net_revenue: netSales.toFixed(2),
        refund_pct: refundPct.toFixed(1),
        gross_margin_pct: marginPct.toFixed(1),
        pct: totalGross > 0 ? (gross / totalGross * 100).toFixed(1) : '0.0',
      };
    }).sort((a, b) => parseFloat(b.gross_sales) - parseFloat(a.gross_sales));

    res.json(rows);
  } catch (err) { console.error(err); res.status(500).json({ error: err.message }); }
});

// Order type (B2B/B2C, Amazon only) and fulfillment channel (FBA/FBM/Shopify) breakdown
app.get('/api/order-breakdown', async (req, res) => {
  const { from, to, channel = 'all' } = req.query;
  const dateFrom = from || '2020-01-01';
  const dateTo = to || new Date().toISOString().split('T')[0];
  // Same order-level revenue rollup pattern used by /api/recent-orders
  const amazonRevenueRollup = `
    SELECT order_id, SUM(gross_sales)::numeric(12,2) AS gross_sales, SUM(net_revenue)::numeric(12,2) AS net_revenue
    FROM v_sku_revenue WHERE channel = 'amazon' GROUP BY order_id
  `;
  const amazonEnriched = `
    SELECT o.amazon_order_id, o.order_date, o.status, o.is_business_order, o.fulfillment_channel,
      COALESCE(r.gross_sales, o.gross_revenue) / vat_divisor(o.shipping_country) AS gross_revenue,
      COALESCE(r.net_revenue, o.net_revenue) / vat_divisor(o.shipping_country) AS net_revenue
    FROM amazon_orders o
    LEFT JOIN (${amazonRevenueRollup}) r ON r.order_id = o.amazon_order_id
  `;
  try {
    const reportingCurrency = await getReportingCurrency();
    const fxRate = await getPeriodRate('GBP', reportingCurrency, dateFrom, dateTo);
    const fx = (n) => (parseFloat(n || 0) * fxRate);

    let orderType = [];
    let fulfillment = [];

    if (channel !== 'shopify') {
      const r = await pool.query(`
        SELECT is_business_order, COUNT(*)::int AS orders, SUM(gross_revenue)::numeric AS gross_revenue, SUM(net_revenue)::numeric AS net_revenue
        FROM (${amazonEnriched}) a WHERE order_date::date BETWEEN $1 AND $2 AND status != 'Canceled'
        GROUP BY is_business_order
      `, [dateFrom, dateTo]);
      orderType = r.rows.map(row => ({
        label: row.is_business_order ? 'Business (B2B)' : 'Consumer (B2C)',
        orders: row.orders,
        gross_revenue: fx(row.gross_revenue).toFixed(2),
        net_revenue: fx(row.net_revenue).toFixed(2),
      }));

      const f = await pool.query(`
        SELECT fulfillment_channel, COUNT(*)::int AS orders, SUM(gross_revenue)::numeric AS gross_revenue, SUM(net_revenue)::numeric AS net_revenue
        FROM (${amazonEnriched}) a WHERE order_date::date BETWEEN $1 AND $2 AND status != 'Canceled'
        GROUP BY fulfillment_channel
      `, [dateFrom, dateTo]);
      fulfillment = f.rows.map(row => ({
        label: row.fulfillment_channel === 'AFN' ? 'FBA' : row.fulfillment_channel === 'MFN' ? 'FBM' : (row.fulfillment_channel || 'Unknown'),
        orders: row.orders,
        gross_revenue: fx(row.gross_revenue).toFixed(2),
        net_revenue: fx(row.net_revenue).toFixed(2),
      }));
    }

    if (channel !== 'amazon') {
      const r = await pool.query(`
        SELECT COUNT(*)::int AS orders, SUM(gross_revenue / vat_divisor(shipping_country))::numeric AS gross_revenue, SUM(net_revenue / vat_divisor(shipping_country))::numeric AS net_revenue
        FROM shopify_orders WHERE order_date::date BETWEEN $1 AND $2 AND financial_status != 'voided'
      `, [dateFrom, dateTo]);
      const row = r.rows[0];
      if (row && row.orders > 0) {
        fulfillment.push({
          label: 'Shopify',
          orders: row.orders,
          gross_revenue: fx(row.gross_revenue).toFixed(2),
          net_revenue: fx(row.net_revenue).toFixed(2),
        });
      }
    }

    const order = { FBA: 0, FBM: 1, Shopify: 2 };
    fulfillment.sort((a, b) => (order[a.label] ?? 9) - (order[b.label] ?? 9));

    res.json({ order_type: orderType, fulfillment, currency_symbol: currencySymbol(reportingCurrency) });
  } catch (err) { console.error(err); res.status(500).json({ error: err.message }); }
});

// P&L — account-wide monthly/weekly/etc. profit & loss, Amazon only (account-level fees
// like subscription/storage are Amazon-specific — see amazon_account_fees, populated by
// the amazon-spapi-proxy finances sync). Mirrors the Product Breakdown P&L panel's own
// Gross Sales -> Discounts -> Refunds -> Net Sales -> COGS -> Fees -> Gross Margin -> PPC
// -> Product Contribution structure, but grouped by period across all SKUs instead of one.
// Core P&L computation, factored out of the /api/pnl route below so the P&L Variance board
// (/api/pnl-variance) can call it twice — once per comparison period — and reuse `totals`
// (the whole-range aggregate, independent of `group`/bucketing) without duplicating any SQL.
async function computePnl({ from, to, group = 'month', channel = 'all', brand, parent_asin, search, fulfillment, order_type }) {
  const dateFrom = from || '2020-01-01';
  const dateTo = to || new Date().toISOString().split('T')[0];
  const trunc = ['day', 'week', 'month', 'quarter', 'year'].includes(group) ? group : 'month';
  // Fulfillment (FBA/FBM) and order type (B2B/B2C) are Amazon-only concepts with no Shopify
  // equivalent — the client only shows these toggles when channel === 'amazon', but guard here
  // too so a stray query param can't silently apply an Amazon-only filter to Shopify order lines.
  const includeAmazon = channel !== 'shopify';
  const includeShopify = channel !== 'amazon';

  const esc = (s) => s.replace(/'/g, "''");
  const brandFilter = brand ? `AND sp.brand = '${esc(brand)}'` : '';
  const parentFilter = parent_asin ? `AND sp.parent_asin = '${esc(parent_asin)}'` : '';
  const searchFilterAmazon = search ? `AND (aol.sku ILIKE '%${esc(search)}%' OR aol.asin ILIKE '%${esc(search)}%' OR ao.amazon_order_id ILIKE '%${esc(search)}%')` : '';
  const searchFilterShopify = search ? `AND (sol.sku ILIKE '%${esc(search)}%' OR so.shopify_order_number::text ILIKE '%${esc(search)}%')` : '';
  const fulfillmentFilter = includeAmazon && fulfillment === 'FBA' ? `AND ao.fulfillment_channel = 'AFN'` : includeAmazon && fulfillment === 'FBM' ? `AND ao.fulfillment_channel = 'MFN'` : '';
  const orderTypeFilter = includeAmazon && order_type === 'B2B' ? `AND ao.is_business_order = true` : includeAmazon && order_type === 'B2C' ? `AND ao.is_business_order = false` : '';

  {
    // Order-line level: units, gross sales, discounts, itemized COGS, order-line fees — grouped by period.
    // COGS formula matches the P&L breakdown panel exactly (itemized standard/freight/demurrage/quality/other
    // with cogs_entries -> sku_parameters -> flat unit_cogs fallback), not the flat shortcut used elsewhere.
    //
    // Amazon and Shopify order lines are unioned at per-line granularity (not pre-aggregated per
    // branch) so a single outer GROUP BY produces correct period totals across both channels.
    // Shopify order lines have no Amazon-style per-line fees (commission, FBA fulfillment, etc.) —
    // those come through separately for Shopify via the MCF fee line below — so they're 0 here.
    const amazonLinesBranch = `
      SELECT
        aol.quantity AS units_sold,
        (((COALESCE(NULLIF(aol.unit_price,0), lp.last_price, 0) * aol.quantity) + COALESCE(aol.shipping_price,0)) / vat_divisor(ao.shipping_country))::numeric(12,2) AS gross_sales,
        (COALESCE(aol.promotion_discount,0) / vat_divisor(ao.shipping_country))::numeric(12,2) AS total_discounts,
        (aol.quantity * COALESCE(
          NULLIF(ce.cogs_standard, 0), NULLIF(sp.cogs_standard, 0),
          CASE WHEN COALESCE(ce.cogs_standard,0)+COALESCE(ce.cogs_freight,0)+COALESCE(ce.cogs_demurrage,0)+COALESCE(ce.cogs_quality,0)+COALESCE(ce.cogs_other,0) = 0
            AND COALESCE(sp.cogs_standard,0)+COALESCE(sp.cogs_freight,0)+COALESCE(sp.cogs_demurrage,0)+COALESCE(sp.cogs_quality,0)+COALESCE(sp.cogs_other,0) = 0
            THEN COALESCE(ce.unit_cogs, sp.unit_cogs, 0) ELSE 0 END, 0)
        )::numeric(12,2) AS cogs_standard,
        (aol.quantity * COALESCE(NULLIF(ce.cogs_freight,   0), NULLIF(sp.cogs_freight,   0), 0))::numeric(12,2) AS cogs_freight,
        (aol.quantity * COALESCE(NULLIF(ce.cogs_demurrage, 0), NULLIF(sp.cogs_demurrage, 0), 0))::numeric(12,2) AS cogs_demurrage,
        (aol.quantity * COALESCE(NULLIF(ce.cogs_quality,   0), NULLIF(sp.cogs_quality,   0), 0))::numeric(12,2) AS cogs_quality,
        (aol.quantity * COALESCE(NULLIF(ce.cogs_other,     0), NULLIF(sp.cogs_other,     0), 0))::numeric(12,2) AS cogs_other,
        (COALESCE(aol.fee_commission,0) / vat_divisor_seller())::numeric(12,2) AS fee_commission,
        (COALESCE(aol.fee_fba_fulfillment,0) / vat_divisor_seller())::numeric(12,2) AS fee_fba_fulfillment,
        (COALESCE(aol.fee_fixed_closing,0) / vat_divisor_seller())::numeric(12,2) AS fee_fixed_closing,
        (COALESCE(aol.fee_variable_closing,0) / vat_divisor_seller())::numeric(12,2) AS fee_variable_closing,
        (COALESCE(aol.fee_digital_services,0) / vat_divisor_seller())::numeric(12,2) AS fee_digital_services,
        (COALESCE(aol.fee_giftwrap_chargeback,0) / vat_divisor_seller())::numeric(12,2) AS fee_giftwrap,
        (COALESCE(aol.fee_shipping_chargeback,0) / vat_divisor_seller())::numeric(12,2) AS fee_shipping_chargeback,
        GREATEST(DATE_TRUNC('${trunc}', ao.order_date), $1::date)::date AS period
      FROM amazon_order_lines aol
      JOIN amazon_orders ao ON ao.amazon_order_id = aol.amazon_order_id
      LEFT JOIN v_sku_last_price lp ON lp.sku = aol.sku
      LEFT JOIN sku_parameters sp ON sp.sku = aol.sku
      LEFT JOIN LATERAL (
        -- Itemized COGS fields are entered in cogs_entries.cogs_currency (GBP/USD/EUR); revenue
        -- figures are all GBP, so convert here at the exchange rate on the order date before
        -- these are combined with anything GBP-denominated. No-op when currency is already GBP.
        SELECT
          ce0.cogs_standard  * COALESCE(fx.rate, 1) AS cogs_standard,
          ce0.cogs_freight   * COALESCE(fx.rate, 1) AS cogs_freight,
          ce0.cogs_demurrage * COALESCE(fx.rate, 1) AS cogs_demurrage,
          ce0.cogs_quality   * COALESCE(fx.rate, 1) AS cogs_quality,
          ce0.cogs_other     * COALESCE(fx.rate, 1) AS cogs_other,
          ce0.unit_cogs      * COALESCE(fx.rate, 1) AS unit_cogs
        FROM cogs_entries ce0
        LEFT JOIN LATERAL (
          SELECT rate FROM exchange_rates
          WHERE base_currency = ce0.cogs_currency AND target_currency = 'GBP'
            AND date <= ao.order_date::date
          ORDER BY date DESC LIMIT 1
        ) fx ON ce0.cogs_currency IS DISTINCT FROM 'GBP'
        WHERE ce0.sku = aol.sku AND ce0.effective_from <= ao.order_date::date
          AND (ce0.effective_to IS NULL OR ce0.effective_to >= ao.order_date::date)
        ORDER BY ce0.effective_from DESC LIMIT 1
      ) ce ON true
      WHERE ao.order_date::date BETWEEN $1 AND $2 AND ao.status != 'Canceled'
        ${brandFilter} ${parentFilter} ${searchFilterAmazon} ${fulfillmentFilter} ${orderTypeFilter}
    `;

    const shopifyLinesBranch = `
      SELECT
        sol.quantity AS units_sold,
        ((sol.unit_price * sol.quantity) / vat_divisor(so.shipping_country))::numeric(12,2) AS gross_sales,
        ((sol.discount_per_unit * sol.quantity) / vat_divisor(so.shipping_country))::numeric(12,2) AS total_discounts,
        (sol.quantity * COALESCE(
          NULLIF(ce.cogs_standard, 0), NULLIF(sp.cogs_standard, 0),
          CASE WHEN COALESCE(ce.cogs_standard,0)+COALESCE(ce.cogs_freight,0)+COALESCE(ce.cogs_demurrage,0)+COALESCE(ce.cogs_quality,0)+COALESCE(ce.cogs_other,0) = 0
            AND COALESCE(sp.cogs_standard,0)+COALESCE(sp.cogs_freight,0)+COALESCE(sp.cogs_demurrage,0)+COALESCE(sp.cogs_quality,0)+COALESCE(sp.cogs_other,0) = 0
            THEN COALESCE(ce.unit_cogs, sp.unit_cogs, 0) ELSE 0 END, 0)
        )::numeric(12,2) AS cogs_standard,
        (sol.quantity * COALESCE(NULLIF(ce.cogs_freight,   0), NULLIF(sp.cogs_freight,   0), 0))::numeric(12,2) AS cogs_freight,
        (sol.quantity * COALESCE(NULLIF(ce.cogs_demurrage, 0), NULLIF(sp.cogs_demurrage, 0), 0))::numeric(12,2) AS cogs_demurrage,
        (sol.quantity * COALESCE(NULLIF(ce.cogs_quality,   0), NULLIF(sp.cogs_quality,   0), 0))::numeric(12,2) AS cogs_quality,
        (sol.quantity * COALESCE(NULLIF(ce.cogs_other,     0), NULLIF(sp.cogs_other,     0), 0))::numeric(12,2) AS cogs_other,
        0::numeric(12,2) AS fee_commission,
        0::numeric(12,2) AS fee_fba_fulfillment,
        0::numeric(12,2) AS fee_fixed_closing,
        0::numeric(12,2) AS fee_variable_closing,
        0::numeric(12,2) AS fee_digital_services,
        0::numeric(12,2) AS fee_giftwrap,
        0::numeric(12,2) AS fee_shipping_chargeback,
        GREATEST(DATE_TRUNC('${trunc}', sol.order_date), $1::date)::date AS period
      FROM shopify_order_lines sol
      JOIN shopify_orders so ON so.shopify_order_id = sol.shopify_order_id
      LEFT JOIN sku_parameters sp ON sp.sku = sol.sku
      LEFT JOIN LATERAL (
        SELECT
          ce0.cogs_standard  * COALESCE(fx.rate, 1) AS cogs_standard,
          ce0.cogs_freight   * COALESCE(fx.rate, 1) AS cogs_freight,
          ce0.cogs_demurrage * COALESCE(fx.rate, 1) AS cogs_demurrage,
          ce0.cogs_quality   * COALESCE(fx.rate, 1) AS cogs_quality,
          ce0.cogs_other     * COALESCE(fx.rate, 1) AS cogs_other,
          ce0.unit_cogs      * COALESCE(fx.rate, 1) AS unit_cogs
        FROM cogs_entries ce0
        LEFT JOIN LATERAL (
          SELECT rate FROM exchange_rates
          WHERE base_currency = ce0.cogs_currency AND target_currency = 'GBP'
            AND date <= sol.order_date::date
          ORDER BY date DESC LIMIT 1
        ) fx ON ce0.cogs_currency IS DISTINCT FROM 'GBP'
        WHERE ce0.sku = sol.sku AND ce0.effective_from <= sol.order_date::date
          AND (ce0.effective_to IS NULL OR ce0.effective_to >= sol.order_date::date)
        ORDER BY ce0.effective_from DESC LIMIT 1
      ) ce ON true
      WHERE sol.order_date::date BETWEEN $1 AND $2
        ${brandFilter} ${parentFilter} ${searchFilterShopify}
    `;

    const combinedBranches = [
      includeAmazon ? amazonLinesBranch : null,
      includeShopify ? shopifyLinesBranch : null,
    ].filter(Boolean).join(' UNION ALL ');

    const linesResult = await pool.query(`
      WITH combined_lines AS (${combinedBranches})
      SELECT
        period,
        SUM(units_sold)::int AS units_sold,
        SUM(gross_sales)::numeric(12,2) AS gross_sales,
        SUM(total_discounts)::numeric(12,2) AS total_discounts,
        SUM(cogs_standard)::numeric(12,2) AS cogs_standard,
        SUM(cogs_freight)::numeric(12,2) AS cogs_freight,
        SUM(cogs_demurrage)::numeric(12,2) AS cogs_demurrage,
        SUM(cogs_quality)::numeric(12,2) AS cogs_quality,
        SUM(cogs_other)::numeric(12,2) AS cogs_other,
        SUM(fee_commission)::numeric(12,2) AS fee_commission,
        SUM(fee_fba_fulfillment)::numeric(12,2) AS fee_fba_fulfillment,
        SUM(fee_fixed_closing)::numeric(12,2) AS fee_fixed_closing,
        SUM(fee_variable_closing)::numeric(12,2) AS fee_variable_closing,
        SUM(fee_digital_services)::numeric(12,2) AS fee_digital_services,
        SUM(fee_giftwrap)::numeric(12,2) AS fee_giftwrap,
        SUM(fee_shipping_chargeback)::numeric(12,2) AS fee_shipping_chargeback
      FROM combined_lines
      GROUP BY 1 ORDER BY 1
    `, [dateFrom, dateTo]);

    // Refunds, attributed by refund_date (independent of the order population above)
    const refundsChannelFilter = channel === 'amazon' ? `AND channel = 'amazon'` : channel === 'shopify' ? `AND channel = 'shopify'` : '';
    const refundsResult = await pool.query(`
      SELECT GREATEST(DATE_TRUNC('${trunc}', refund_date), $1::date)::date AS period, SUM(amount_refunded / vat_divisor(shipping_country))::numeric AS total_refunded, SUM(quantity_refunded)::int AS units_refunded
      FROM v_refunds_by_date WHERE refund_date::date BETWEEN $1 AND $2 ${refundsChannelFilter}
      GROUP BY 1
    `, [dateFrom, dateTo]);

    // Commission reversal / refund admin fee, attributed by refund_date (same table/date basis
    // as refundsResult above). Amazon-only — Shopify has no equivalent. Kept as a separate query
    // from v_refunds_by_date (a view we don't have DDL access to alter) since these two columns
    // only exist on amazon_order_line_refunds.
    //
    // Amazon sometimes posts the monetary refund before the commission-reversal fee event
    // settles (fee_commission_refunded/fee_refund_admin still 0 despite a real amount_refunded).
    // For those rows, estimate from the original per-unit commission on the order line, prorated
    // by quantity refunded, with the admin fee at this account's own observed settled ratio
    // (~20% of the reversed commission — Amazon's admin cut on refunds).
    const refundFeesResult = includeAmazon ? await pool.query(`
      SELECT GREATEST(DATE_TRUNC('${trunc}', olr.refund_date), $1::date)::date AS period,
        SUM((CASE WHEN olr.fee_commission_refunded > 0 THEN olr.fee_commission_refunded
          ELSE COALESCE(aol.fee_commission / NULLIF(aol.quantity, 0), 0) * olr.quantity_refunded END) / vat_divisor_seller())::numeric AS fee_commission_refunded,
        SUM((CASE WHEN olr.fee_refund_admin > 0 THEN olr.fee_refund_admin
          ELSE COALESCE(aol.fee_commission / NULLIF(aol.quantity, 0), 0) * olr.quantity_refunded * 0.2 END) / vat_divisor_seller())::numeric AS fee_refund_admin,
        SUM((CASE WHEN olr.fee_digital_services_refunded > 0 THEN olr.fee_digital_services_refunded
          ELSE COALESCE(aol.fee_digital_services / NULLIF(aol.quantity, 0), 0) * olr.quantity_refunded END) / vat_divisor_seller())::numeric AS fee_digital_services_refunded,
        BOOL_OR(olr.amount_refunded > 0 AND COALESCE(olr.fee_commission_refunded, 0) = 0) AS has_estimated
      FROM amazon_order_line_refunds olr
      LEFT JOIN amazon_order_lines aol ON aol.amazon_order_id = olr.amazon_order_id AND aol.sku = olr.sku
      WHERE olr.refund_date::date BETWEEN $1 AND $2
      GROUP BY 1
    `, [dateFrom, dateTo]) : { rows: [] };

    // COGS credit-back for genuine physical returns — priced at the COGS rate active on the
    // ORIGINAL order date (reversing at the same cost basis it was recorded at), but attributed
    // to the matching REFUND's date rather than the physical return_date, so it lands in the
    // same period as the revenue reversal it corresponds to (matches refundsResult above). Each
    // return row is matched to its nearest-in-time refund event on the same order/sku (refund
    // usually precedes the physical return by ~1-2 weeks in this account, but not always, so
    // "nearest" rather than "most recent prior"). A refund alone does NOT credit COGS here —
    // only a matching row in amazon_customer_returns (Amazon's FBA Customer Returns report)
    // does, since a refund only reverses revenue and doesn't mean the unit physically came back.
    // Same credit-back rate as above, but reports the non-sellable-disposition slice
    // separately (total_cogs_scrapped) alongside the existing unfiltered total
    // (total_cogs_returned, unchanged — still credits every return regardless of
    // disposition). This isn't a replacement of the returns credit: it's an additional
    // read of the same join, so a unit that comes back CUSTOMER_DAMAGED/DEFECTIVE/etc.
    // (i.e. not resellable) also surfaces its original standard-cost rate as its own
    // number, for the Scrap P&L line below to carve out of the combined Std COGS total.
    // NULL/unrecognised disposition is treated as sellable (benefit of the doubt — we
    // only flag scrap on explicit non-SELLABLE evidence from Amazon's own report).
    const isScrapDisposition = `acr.disposition IS NOT NULL AND UPPER(acr.disposition) != 'SELLABLE'`;
    const returnsCogsResult = includeAmazon ? await pool.query(`
      SELECT GREATEST(DATE_TRUNC('${trunc}', COALESCE(rf.refund_date, acr.return_date)), $1::date)::date AS period,
        SUM(acr.quantity * (
          COALESCE(
            NULLIF(ce.cogs_standard, 0), NULLIF(sp.cogs_standard, 0),
            CASE WHEN COALESCE(ce.cogs_standard,0)+COALESCE(ce.cogs_freight,0)+COALESCE(ce.cogs_demurrage,0)+COALESCE(ce.cogs_quality,0)+COALESCE(ce.cogs_other,0) = 0
              AND COALESCE(sp.cogs_standard,0)+COALESCE(sp.cogs_freight,0)+COALESCE(sp.cogs_demurrage,0)+COALESCE(sp.cogs_quality,0)+COALESCE(sp.cogs_other,0) = 0
              THEN COALESCE(ce.unit_cogs, sp.unit_cogs, 0) ELSE 0 END, 0)
          + COALESCE(NULLIF(ce.cogs_freight,   0), NULLIF(sp.cogs_freight,   0), 0)
          + COALESCE(NULLIF(ce.cogs_demurrage, 0), NULLIF(sp.cogs_demurrage, 0), 0)
          + COALESCE(NULLIF(ce.cogs_quality,   0), NULLIF(sp.cogs_quality,   0), 0)
          + COALESCE(NULLIF(ce.cogs_other,     0), NULLIF(sp.cogs_other,     0), 0)
        ))::numeric AS total_cogs_returned,
        SUM(CASE WHEN ${isScrapDisposition} THEN acr.quantity * (
          COALESCE(
            NULLIF(ce.cogs_standard, 0), NULLIF(sp.cogs_standard, 0),
            CASE WHEN COALESCE(ce.cogs_standard,0)+COALESCE(ce.cogs_freight,0)+COALESCE(ce.cogs_demurrage,0)+COALESCE(ce.cogs_quality,0)+COALESCE(ce.cogs_other,0) = 0
              AND COALESCE(sp.cogs_standard,0)+COALESCE(sp.cogs_freight,0)+COALESCE(sp.cogs_demurrage,0)+COALESCE(sp.cogs_quality,0)+COALESCE(sp.cogs_other,0) = 0
              THEN COALESCE(ce.unit_cogs, sp.unit_cogs, 0) ELSE 0 END, 0)
          + COALESCE(NULLIF(ce.cogs_freight,   0), NULLIF(sp.cogs_freight,   0), 0)
          + COALESCE(NULLIF(ce.cogs_demurrage, 0), NULLIF(sp.cogs_demurrage, 0), 0)
          + COALESCE(NULLIF(ce.cogs_quality,   0), NULLIF(sp.cogs_quality,   0), 0)
          + COALESCE(NULLIF(ce.cogs_other,     0), NULLIF(sp.cogs_other,     0), 0)
        ) ELSE 0 END)::numeric AS total_cogs_scrapped
      FROM amazon_customer_returns acr
      JOIN amazon_orders ao ON ao.amazon_order_id = acr.amazon_order_id
      LEFT JOIN sku_parameters sp ON sp.sku = acr.sku
      LEFT JOIN LATERAL (
        SELECT olr.refund_date FROM amazon_order_line_refunds olr
        WHERE olr.amazon_order_id = acr.amazon_order_id AND olr.sku = acr.sku
        ORDER BY ABS(EXTRACT(EPOCH FROM (olr.refund_date - acr.return_date::timestamptz))) ASC
        LIMIT 1
      ) rf ON true
      LEFT JOIN LATERAL (
        SELECT
          ce0.cogs_standard  * COALESCE(fx.rate, 1) AS cogs_standard,
          ce0.cogs_freight   * COALESCE(fx.rate, 1) AS cogs_freight,
          ce0.cogs_demurrage * COALESCE(fx.rate, 1) AS cogs_demurrage,
          ce0.cogs_quality   * COALESCE(fx.rate, 1) AS cogs_quality,
          ce0.cogs_other     * COALESCE(fx.rate, 1) AS cogs_other,
          ce0.unit_cogs      * COALESCE(fx.rate, 1) AS unit_cogs
        FROM cogs_entries ce0
        LEFT JOIN LATERAL (
          SELECT rate FROM exchange_rates
          WHERE base_currency = ce0.cogs_currency AND target_currency = 'GBP'
            AND date <= ao.order_date::date
          ORDER BY date DESC LIMIT 1
        ) fx ON ce0.cogs_currency IS DISTINCT FROM 'GBP'
        WHERE ce0.sku = acr.sku
          AND ce0.effective_from <= ao.order_date::date
          AND (ce0.effective_to IS NULL OR ce0.effective_to >= ao.order_date::date)
        ORDER BY ce0.effective_from DESC LIMIT 1
      ) ce ON true
      WHERE COALESCE(rf.refund_date::date, acr.return_date) BETWEEN $1 AND $2 ${brandFilter} ${parentFilter} ${fulfillmentFilter} ${orderTypeFilter}
      GROUP BY 1
    `, [dateFrom, dateTo]) : { rows: [] };

    // PPC spend, Amazon Ads only
    const ppcResult = await pool.query(`
      SELECT GREATEST(DATE_TRUNC('${trunc}', report_date), $1::date)::date AS period, SUM(cost / vat_divisor_seller())::numeric AS ppc_cost, SUM(units_sold_clicks_14d)::int AS ppc_units
      FROM amazon_ppc_product_performance WHERE report_date BETWEEN $1 AND $2
      GROUP BY 1
    `, [dateFrom, dateTo]);

    // Vine giveaway units, Amazon only — see v_amazon_vine_order_lines (migrateVineSchema
    // above) for the classification. Not run through brand/parent/fulfillment/order_type/
    // search filters, matching ppcResult and refundsResult above — this endpoint's
    // supplementary per-period metrics only respect the channel split, not the main
    // sales query's finer filters.
    const vineResult = includeAmazon ? await pool.query(`
      SELECT GREATEST(DATE_TRUNC('${trunc}', order_date), $1::date)::date AS period, SUM(quantity)::int AS vine_units
      FROM v_amazon_vine_order_lines WHERE order_date::date BETWEEN $1 AND $2
      GROUP BY 1
    `, [dateFrom, dateTo]) : { rows: [] };

    // Account-level fees (subscription, storage, coupons, etc.) — itemized by whatever fee_type
    // Amazon actually reports, rather than a hardcoded row list, since these categories are only
    // as good as what's been synced via amazon-spapi-proxy's finances job. Adjustment-type events
    // (inventory reimbursements/disposals) are kept in their own bucket, matching the reference
    // P&L's separate "Adjustments" line rather than being folded into "Fees". ReserveDebit and
    // ReserveCredit are excluded entirely here (at the SQL level) — they're a rolling cash-flow
    // timing mechanism (Amazon holding back and releasing settlement funds against future
    // returns/risk), not a real gain or loss, so they don't belong on an accrual P&L. They'll
    // surface on the Cash Flow page once that's built out. FBALongTermStorageFee is also
    // excluded here — Amazon's Financial Events only carry a settlement (posted_date) for this
    // fee, not the inventory-age snapshot date it was actually calculated from, so it's sourced
    // instead from amazon_ltsf_charges (keyed by snapshot_date) below and merged back in.
    // Adjustment-sourced rows (inventory reimbursements/disposals compensation) are NOT run
    // through vat_divisor_seller() - they're Amazon paying the seller back, not a fee charge, so
    // VAT-on-fees doesn't apply to them the way it does to Commission/Storage/Subscription/etc.
    const accountFeesResult = await pool.query(`
      SELECT GREATEST(DATE_TRUNC('${trunc}', posted_date), $1::date)::date AS period, event_source, fee_type,
        SUM(CASE WHEN event_source = 'Adjustment' THEN amount ELSE amount / vat_divisor_seller() END)::numeric AS amount
      FROM amazon_account_fees WHERE posted_date::date BETWEEN $1 AND $2
        AND fee_type NOT IN ('ReserveDebit', 'ReserveCredit', 'FBALongTermStorageFee')
      GROUP BY 1, 2, 3
    `, [dateFrom, dateTo]);

    // FBA Long-Term Storage Fee, sourced by snapshot_date (when the fee was actually accrued,
    // per the monthly inventory-age snapshot) rather than posted_date (when Amazon settled it —
    // sometimes a full month or more later). Synced separately via amazon-spapi-proxy's
    // /sync-ltsf endpoint, which pulls Amazon's Reports API "FBA Long-Term Storage Fee Charges"
    // report into amazon_ltsf_charges. Merged into accountFeesByPeriod/feeTypeTotals below so it
    // flows through the same itemized-fees display and total logic as every other fee type.
    const ltsfResult = await pool.query(`
      SELECT GREATEST(DATE_TRUNC('${trunc}', snapshot_date), $1::date)::date AS period, SUM(amount / vat_divisor_seller())::numeric AS amount
      FROM amazon_ltsf_charges WHERE snapshot_date BETWEEN $1 AND $2
      GROUP BY 1
    `, [dateFrom, dateTo]);

    // MCF (Multi-Channel Fulfillment) fees — Amazon charges the account to fulfil a Shopify
    // order out of FBA inventory. The fee itself comes from Amazon's Financial Events (same
    // sync as the other account-level fees), so it's a product-attributable Amazon cost even
    // though the underlying order is a Shopify order — shown as its own line under Fees,
    // grouped independently of the Amazon order-line filters above (fulfillment/order_type/
    // search/brand don't apply to a Shopify-side order).
    const mcfResult = await pool.query(`
      SELECT GREATEST(DATE_TRUNC('${trunc}', fee_date), $1::date)::date AS period, SUM(fee_amount / vat_divisor_seller())::numeric AS mcf_fees
      FROM amazon_mcf_fees WHERE fee_date::date BETWEEN $1 AND $2
      GROUP BY 1
    `, [dateFrom, dateTo]);

    // Destruction/removal fees — Amazon's charge for disposing of (not selling) FBA
    // inventory, synced via amazon-spapi-proxy's amazon_removal_fees (see runSyncFinances'
    // RemovalShipmentEventList handling). fee_amount is already stored negative (a cost) at
    // sync time, unlike mcf_fees/ltsf_charges above which store a positive magnitude — so,
    // unlike those, this is NOT negated again below.
    const destructionResult = await pool.query(`
      SELECT GREATEST(DATE_TRUNC('${trunc}', fee_date), $1::date)::date AS period, SUM(fee_amount / vat_divisor_seller())::numeric AS amount
      FROM amazon_removal_fees WHERE fee_date::date BETWEEN $1 AND $2
      GROUP BY 1
    `, [dateFrom, dateTo]);

    const reportingCurrency = await getReportingCurrency();
    const fxRate = await getPeriodRate('GBP', reportingCurrency, dateFrom, dateTo);
    const fx = (n) => (parseFloat(n || 0) * fxRate);

    // Index refunds/PPC/MCF by period key for merging
    const refundsByPeriod = {};
    const unitsRefundedByPeriod = {};
    for (const r of refundsResult.rows) {
      const key = r.period.toISOString().split('T')[0];
      refundsByPeriod[key] = parseFloat(r.total_refunded || 0);
      unitsRefundedByPeriod[key] = parseInt(r.units_refunded || 0, 10);
    }
    const refundFeesByPeriod = {};
    for (const r of refundFeesResult.rows) {
      const key = r.period.toISOString().split('T')[0];
      refundFeesByPeriod[key] = {
        commission_refunded: parseFloat(r.fee_commission_refunded || 0),
        refund_admin_fee: parseFloat(r.fee_refund_admin || 0),
        digital_services_refunded: parseFloat(r.fee_digital_services_refunded || 0),
      };
    }
    const returnsCogsByPeriod = {};
    const scrapCogsByPeriod = {};
    for (const r of returnsCogsResult.rows) {
      const key = r.period.toISOString().split('T')[0];
      returnsCogsByPeriod[key] = parseFloat(r.total_cogs_returned || 0);
      scrapCogsByPeriod[key] = parseFloat(r.total_cogs_scrapped || 0);
    }
    const destructionByPeriod = {};
    for (const r of destructionResult.rows) destructionByPeriod[r.period.toISOString().split('T')[0]] = parseFloat(r.amount || 0);
    const ppcByPeriod = {};
    const ppcUnitsByPeriod = {};
    for (const r of ppcResult.rows) {
      const key = r.period.toISOString().split('T')[0];
      ppcByPeriod[key] = parseFloat(r.ppc_cost || 0);
      ppcUnitsByPeriod[key] = parseInt(r.ppc_units || 0, 10);
    }
    const vineUnitsByPeriod = {};
    for (const r of vineResult.rows) {
      vineUnitsByPeriod[r.period.toISOString().split('T')[0]] = parseInt(r.vine_units || 0, 10);
    }
    const mcfByPeriod = {};
    for (const r of mcfResult.rows) mcfByPeriod[r.period.toISOString().split('T')[0]] = parseFloat(r.mcf_fees || 0);

    // Account fees: group by period, split into (a) named fee_type rows for display and
    // (b) itemized Adjustment rows by fee_type (e.g. ReserveDebit, WAREHOUSE_LOST,
    // REVERSAL_REIMBURSEMENT), per period. Also track fee_type totals across the whole
    // range so the UI can list only the categories that actually have data.
    const accountFeesByPeriod = {}; // { period: { [feeType]: amount } }
    const adjustmentsByPeriod = {}; // { period: amount } — scalar total, kept for OPEX math
    const adjustmentItemsByPeriod = {}; // { period: { [feeType]: amount } } — itemized, for the dropdown
    const feeTypeTotals = {}; // { feeType: totalAbsAmount } — for sorting which rows to show
    const adjustmentTypeTotals = {}; // { feeType: totalAbsAmount } — same, for Adjustments dropdown
    // FBAPerUnitFulfillmentFee is Amazon's own name for an MCF (Multi-Channel Fulfillment)
    // charge — amazon-spapi-proxy's finances sync folds these into the generic account-fees
    // bucket (see its S02- handling) because they can't always be linked back to a specific
    // Shopify order, but it's still a product-attributable fulfillment cost like the
    // order-matched MCF fees above, not an account-wide overhead — kept out of
    // accountFeesByPeriod/OPEX and merged into lineFees.mcf (Fees) below instead.
    const mcfAccountFeeByPeriod = {}; // { period: amount } — raw GBP, same convention as accountFeesByPeriod
    for (const r of accountFeesResult.rows) {
      const key = r.period.toISOString().split('T')[0];
      const amt = parseFloat(r.amount || 0);
      if (r.event_source === 'Adjustment') {
        adjustmentsByPeriod[key] = (adjustmentsByPeriod[key] || 0) + amt;
        if (!adjustmentItemsByPeriod[key]) adjustmentItemsByPeriod[key] = {};
        adjustmentItemsByPeriod[key][r.fee_type] = (adjustmentItemsByPeriod[key][r.fee_type] || 0) + amt;
        adjustmentTypeTotals[r.fee_type] = (adjustmentTypeTotals[r.fee_type] || 0) + Math.abs(amt);
      } else if (r.fee_type === 'FBAPerUnitFulfillmentFee') {
        mcfAccountFeeByPeriod[key] = (mcfAccountFeeByPeriod[key] || 0) + amt;
      } else {
        if (!accountFeesByPeriod[key]) accountFeesByPeriod[key] = {};
        accountFeesByPeriod[key][r.fee_type] = (accountFeesByPeriod[key][r.fee_type] || 0) + amt;
        feeTypeTotals[r.fee_type] = (feeTypeTotals[r.fee_type] || 0) + Math.abs(amt);
      }
    }
    // Merge in the accrual-dated LTSF rows (see comment above ltsfResult) under the same
    // 'FBALongTermStorageFee' key the old settlement-dated query used to populate, so the P&L
    // display, sort-by-magnitude, and __total__ aggregation logic below don't need to know this
    // fee type now comes from a different table.
    for (const r of ltsfResult.rows) {
      const key = r.period.toISOString().split('T')[0];
      const amt = parseFloat(r.amount || 0);
      if (!accountFeesByPeriod[key]) accountFeesByPeriod[key] = {};
      accountFeesByPeriod[key]['FBALongTermStorageFee'] = (accountFeesByPeriod[key]['FBALongTermStorageFee'] || 0) + amt;
      feeTypeTotals['FBALongTermStorageFee'] = (feeTypeTotals['FBALongTermStorageFee'] || 0) + Math.abs(amt);
    }
    const accountFeeTypes = Object.keys(feeTypeTotals).sort((a, b) => feeTypeTotals[b] - feeTypeTotals[a]);
    const adjustmentTypes = Object.keys(adjustmentTypeTotals).sort((a, b) => adjustmentTypeTotals[b] - adjustmentTypeTotals[a]);

    function buildPeriodRow(periodKey, r) {
      const unitsSold = parseInt(r?.units_sold || 0, 10);
      const unitsRefunded = unitsRefundedByPeriod[periodKey] || 0;
      const ppcUnits = ppcUnitsByPeriod[periodKey] || 0;
      const vineUnits = vineUnitsByPeriod[periodKey] || 0;
      // Vine giveaways aren't ad-attributed or organic sales - carve them out of the
      // organic bucket the same way ppc units are (matches Product Breakdown's convention).
      const organicUnits = Math.max(unitsSold - ppcUnits - vineUnits, 0);
      const grossSales = fx(r?.gross_sales || 0);
      const totalDiscounts = fx(r?.total_discounts || 0);
      const netRevenue = grossSales - totalDiscounts;
      const totalRefunded = fx(refundsByPeriod[periodKey] || 0);
      const netSales = netRevenue - totalRefunded;
      // Sign convention: every cost/fee value below is stored NEGATIVE (an outflow),
      // so totals are computed by simple addition. This avoids the double-negation bug
      // that happens when magnitudes (positive) and pre-signed deltas (negative) are mixed
      // under a single subtraction.
      const cogs = {
        standard: -fx(r?.cogs_standard || 0),
        freight: -fx(r?.cogs_freight || 0),
        demurrage: -fx(r?.cogs_demurrage || 0),
        quality: -fx(r?.cogs_quality || 0),
        other: -fx(r?.cogs_other || 0),
        // Credit-back for genuine physical returns only (amazon_customer_returns), not every
        // refund — see returnsCogsResult above. Unchanged by the scrap carve-out below: still
        // credits every matched return regardless of disposition.
        returned: fx(returnsCogsByPeriod[periodKey] || 0),
        // Write-off for returns Amazon's own report marks as not sellable (disposition !=
        // SELLABLE) — valued at the same standard-cost rate as a sale, but shown as its own
        // negative line rather than silently netting to zero inside Std COGS the way a
        // resellable return correctly does via `returned` above. This is additive (not a
        // transfer out of `returned`, which keeps crediting the same as before) — see
        // isScrapDisposition above for exactly which dispositions count.
        scrap: -fx(scrapCogsByPeriod[periodKey] || 0),
      };
      cogs.total = cogs.standard + cogs.freight + cogs.demurrage + cogs.quality + cogs.other + cogs.returned + cogs.scrap;
      const refundFees = refundFeesByPeriod[periodKey] || { commission_refunded: 0, refund_admin_fee: 0, digital_services_refunded: 0 };
      const lineFees = {
        commission: -fx(r?.fee_commission || 0),
        // Amazon reverses (credits back) its commission on a refund, but keeps ~20% of that
        // reversal as an admin fee (RefundCommission) — see runSyncFinances in
        // amazon-spapi-proxy. Both are refund-date-scoped like total_refunded above, not
        // order-date-scoped like the original commission.
        commission_refunded: fx(refundFees.commission_refunded || 0), // positive: a credit
        fba_fulfillment: -fx(r?.fee_fba_fulfillment || 0),
        fixed_closing: -fx(r?.fee_fixed_closing || 0),
        variable_closing: -fx(r?.fee_variable_closing || 0),
        // Digital Services Fee also gets partially reversed on refund - netted directly into
        // this line (not a separate row like commission_refunded) since it's a small fee.
        digital_services: -fx(r?.fee_digital_services || 0) + fx(refundFees.digital_services_refunded || 0),
        giftwrap: -fx(r?.fee_giftwrap || 0),
        shipping_chargeback: -fx(r?.fee_shipping_chargeback || 0),
        refund_admin_fee: -fx(refundFees.refund_admin_fee || 0), // negative: a charge
        // MCF fee, combining both sources this account has: the order-matched sync
        // (amazon_mcf_fees, period-keyed independently of the Amazon order-line query above
        // since the underlying order is a Shopify order fulfilled via FBA) and the
        // unmatched-but-still-real charges Amazon's Financial Events report under
        // FBAPerUnitFulfillmentFee (see mcfAccountFeeByPeriod above — already negative).
        mcf: -fx(mcfByPeriod[periodKey] || 0) + fx(mcfAccountFeeByPeriod[periodKey] || 0),
        // Amazon's fee for disposing of (destroying/liquidating/donating) FBA inventory —
        // see amazon_removal_fees comment above. Already negative from the sync, so fx() is
        // applied without an extra unary minus (unlike fba_fulfillment/mcf above).
        destruction: fx(destructionByPeriod[periodKey] || 0),
      };
      const lineFeesTotal = Object.values(lineFees).reduce((s, v) => s + v, 0); // negative
      const accountFeesRaw = accountFeesByPeriod[periodKey] || {};
      const accountFees = {};
      let accountFeesTotal = 0;
      for (const ft of accountFeeTypes) {
        const v = fx(accountFeesRaw[ft] || 0); // already negative from sync (charges stored as -Math.abs)
        accountFees[ft] = v;
        accountFeesTotal += v;
      }
      const adjustments = fx(adjustmentsByPeriod[periodKey] || 0); // signed as Amazon reports it (can be +/-)
      const adjustmentItemsRaw = adjustmentItemsByPeriod[periodKey] || {};
      const adjustmentItems = {};
      for (const at of adjustmentTypes) {
        adjustmentItems[at] = fx(adjustmentItemsRaw[at] || 0); // signed as Amazon reports it (can be +/-)
      }
      const ppcCost = -fx(ppcByPeriod[periodKey] || 0); // negative (spend)

      // Gross Margin / Product Contribution only include costs that can be attributed to a
      // specific product/order line: COGS, per-order-line fees (commission, FBA fulfillment,
      // closing fees, etc.), and PPC spend. Everything account-wide/not product-attributable
      // (Amazon's account-level fees + adjustments, plus future headcount/fixed-cost entries)
      // lives under OPEX — the bridge from Product Contribution down to the true bottom-line
      // Profit. Headcount and Fixed Costs have no data source yet (scaffolded at 0), so OPEX
      // currently equals Other Fees.
      const grossMargin = netSales + cogs.total + lineFeesTotal; // netSales minus |cogs| minus |product fees|
      const productContribution = grossMargin + ppcCost;
      const otherFeesTotal = accountFeesTotal + adjustments; // negative-leaning, but adjustments can be +
      const headcountTotal = 0; // no data source yet
      const fixedCostsTotal = 0; // no data source yet — manual known_outflows entries are
      // deliberately NOT wired into P&L (only Cash Flow); see Settings -> Cash Flow.
      const opexTotal = headcountTotal + otherFeesTotal + fixedCostsTotal;
      const profit = productContribution + opexTotal;

      const marginPct = netSales > 0 ? (productContribution / netSales * 100) : 0;
      const cogsMagnitude = Math.abs(cogs.total);
      // P&L page ROI = Profit / COGS (account-wide bottom line vs. cost of goods) — distinct
      // from the Product Breakdown page's ROI, which is Product Contribution / COGS (per-SKU,
      // before OPEX is allocated). Profit is computed above, so this always reflects the
      // post-OPEX bottom line.
      const roiPct = cogsMagnitude > 0 ? (profit / cogsMagnitude * 100) : 0;
      const profitPct = netSales > 0 ? (profit / netSales * 100) : 0;

      return {
        period: periodKey,
        units_sold: unitsSold,
        units_refunded: -unitsRefunded,
        net_units_sold: unitsSold - unitsRefunded,
        organic_units: organicUnits,
        ppc_units: ppcUnits,
        vine_units: vineUnits,
        gross_sales: grossSales.toFixed(2),
        total_discounts: (-totalDiscounts).toFixed(2),
        net_revenue: netRevenue.toFixed(2),
        total_refunded: (-totalRefunded).toFixed(2),
        net_sales: netSales.toFixed(2),
        cogs: {
          standard: cogs.standard.toFixed(2),
          freight: cogs.freight.toFixed(2),
          demurrage: cogs.demurrage.toFixed(2),
          quality: cogs.quality.toFixed(2),
          other: cogs.other.toFixed(2),
          returned: cogs.returned.toFixed(2),
          scrap: cogs.scrap.toFixed(2),
          total: cogs.total.toFixed(2),
        },
        fees: {
          commission: lineFees.commission.toFixed(2),
          commission_refunded: lineFees.commission_refunded.toFixed(2),
          fba_fulfillment: lineFees.fba_fulfillment.toFixed(2),
          fixed_closing: lineFees.fixed_closing.toFixed(2),
          variable_closing: lineFees.variable_closing.toFixed(2),
          digital_services: lineFees.digital_services.toFixed(2),
          giftwrap: lineFees.giftwrap.toFixed(2),
          shipping_chargeback: lineFees.shipping_chargeback.toFixed(2),
          refund_admin_fee: lineFees.refund_admin_fee.toFixed(2),
          mcf: lineFees.mcf.toFixed(2),
          destruction: lineFees.destruction.toFixed(2),
          total: lineFeesTotal.toFixed(2),
        },
        ppc_cost: ppcCost.toFixed(2),
        gross_margin: grossMargin.toFixed(2),
        product_contribution: productContribution.toFixed(2),
        margin_pct: marginPct.toFixed(1),
        roi_pct: roiPct.toFixed(1),
        // OPEX — account-wide operating expenses that can't be attributed to a specific
        // product, bridging Product Contribution down to Profit. Headcount and Fixed Costs
        // are scaffolded categories with no data source yet (always 0) — manual
        // known_outflows entries (Settings -> Cash Flow) are deliberately not wired in
        // here, only into the cash projection; Other Fees holds everything Amazon charges
        // at the account level (subscription, storage, coupons) plus inventory Adjustments
        // (excluding Reserve Debit/Credit, which are cash-flow timing rather than P&L
        // items — see comment above accountFeesResult).
        opex: {
          headcount: { total: headcountTotal.toFixed(2) },
          fixed_costs: { total: fixedCostsTotal.toFixed(2) },
          other_fees: {
            account_fees: Object.fromEntries(Object.entries(accountFees).map(([k, v]) => [k, v.toFixed(2)])),
            account_fees_total: accountFeesTotal.toFixed(2),
            adjustments: adjustments.toFixed(2),
            adjustment_items: Object.fromEntries(Object.entries(adjustmentItems).map(([k, v]) => [k, v.toFixed(2)])),
            total: otherFeesTotal.toFixed(2),
          },
          total: opexTotal.toFixed(2),
        },
        profit: profit.toFixed(2),
        profit_pct: profitPct.toFixed(1),
      };
    }

    // Union of all period keys seen across lines/refunds/ppc/account-fees, so a period with
    // e.g. only a subscription fee and no sales still shows up as its own column.
    const allPeriodKeys = new Set([
      ...linesResult.rows.map(r => r.period.toISOString().split('T')[0]),
      ...Object.keys(refundsByPeriod),
      ...Object.keys(refundFeesByPeriod),
      ...Object.keys(returnsCogsByPeriod),
      ...Object.keys(ppcByPeriod),
      ...Object.keys(accountFeesByPeriod),
      ...Object.keys(adjustmentsByPeriod),
      ...Object.keys(mcfByPeriod),
      ...Object.keys(mcfAccountFeeByPeriod),
      ...Object.keys(scrapCogsByPeriod),
      ...Object.keys(destructionByPeriod),
    ]);
    const linesByPeriod = {};
    for (const r of linesResult.rows) linesByPeriod[r.period.toISOString().split('T')[0]] = r;

    const periods = [...allPeriodKeys].sort().map(key => buildPeriodRow(key, linesByPeriod[key]));

    // Total row — recompute from summed raw inputs rather than summing already-rounded
    // period rows, so rounding doesn't drift the total away from period-by-period figures.
    const totalRaw = linesResult.rows.reduce((acc, r) => {
      acc.units_sold += parseInt(r.units_sold || 0, 10);
      acc.gross_sales += parseFloat(r.gross_sales || 0);
      acc.total_discounts += parseFloat(r.total_discounts || 0);
      acc.cogs_standard += parseFloat(r.cogs_standard || 0);
      acc.cogs_freight += parseFloat(r.cogs_freight || 0);
      acc.cogs_demurrage += parseFloat(r.cogs_demurrage || 0);
      acc.cogs_quality += parseFloat(r.cogs_quality || 0);
      acc.cogs_other += parseFloat(r.cogs_other || 0);
      acc.fee_commission += parseFloat(r.fee_commission || 0);
      acc.fee_fba_fulfillment += parseFloat(r.fee_fba_fulfillment || 0);
      acc.fee_fixed_closing += parseFloat(r.fee_fixed_closing || 0);
      acc.fee_variable_closing += parseFloat(r.fee_variable_closing || 0);
      acc.fee_digital_services += parseFloat(r.fee_digital_services || 0);
      acc.fee_giftwrap += parseFloat(r.fee_giftwrap || 0);
      acc.fee_shipping_chargeback += parseFloat(r.fee_shipping_chargeback || 0);
      return acc;
    }, { units_sold: 0, gross_sales: 0, total_discounts: 0, cogs_standard: 0, cogs_freight: 0, cogs_demurrage: 0, cogs_quality: 0, cogs_other: 0, fee_commission: 0, fee_fba_fulfillment: 0, fee_fixed_closing: 0, fee_variable_closing: 0, fee_digital_services: 0, fee_giftwrap: 0, fee_shipping_chargeback: 0 });
    totalRaw.period = '__total__';
    // Total refunds/ppc/account-fees/adjustments are just the sum over all real periods —
    // captured before adding the '__total__' key itself, so it can't fold into its own sum.
    const sumMap = (m) => Object.values(m).reduce((s, v) => s + v, 0);
    const perPeriodAccountFees = Object.values(accountFeesByPeriod);
    const perPeriodAdjustmentItems = Object.values(adjustmentItemsByPeriod);
    refundsByPeriod['__total__'] = sumMap(refundsByPeriod);
    unitsRefundedByPeriod['__total__'] = sumMap(unitsRefundedByPeriod);
    refundFeesByPeriod['__total__'] = {
      commission_refunded: Object.values(refundFeesByPeriod).reduce((s, v) => s + (v.commission_refunded || 0), 0),
      refund_admin_fee: Object.values(refundFeesByPeriod).reduce((s, v) => s + (v.refund_admin_fee || 0), 0),
      digital_services_refunded: Object.values(refundFeesByPeriod).reduce((s, v) => s + (v.digital_services_refunded || 0), 0),
    };
    returnsCogsByPeriod['__total__'] = sumMap(returnsCogsByPeriod);
    scrapCogsByPeriod['__total__'] = sumMap(scrapCogsByPeriod);
    destructionByPeriod['__total__'] = sumMap(destructionByPeriod);
    ppcByPeriod['__total__'] = sumMap(ppcByPeriod);
    ppcUnitsByPeriod['__total__'] = sumMap(ppcUnitsByPeriod);
    vineUnitsByPeriod['__total__'] = sumMap(vineUnitsByPeriod);
    adjustmentsByPeriod['__total__'] = sumMap(adjustmentsByPeriod);
    mcfByPeriod['__total__'] = sumMap(mcfByPeriod);
    mcfAccountFeeByPeriod['__total__'] = sumMap(mcfAccountFeeByPeriod);
    accountFeesByPeriod['__total__'] = {};
    for (const ft of accountFeeTypes) {
      accountFeesByPeriod['__total__'][ft] = perPeriodAccountFees.reduce((s, m) => s + (m[ft] || 0), 0);
    }
    adjustmentItemsByPeriod['__total__'] = {};
    for (const at of adjustmentTypes) {
      adjustmentItemsByPeriod['__total__'][at] = perPeriodAdjustmentItems.reduce((s, m) => s + (m[at] || 0), 0);
    }
    const totals = buildPeriodRow('__total__', totalRaw);

    return {
      periods,
      totals,
      account_fee_types: accountFeeTypes,
      adjustment_types: adjustmentTypes,
      currency_symbol: currencySymbol(reportingCurrency),
      group: trunc,
    };
  }
}

app.get('/api/pnl', async (req, res) => {
  try {
    res.json(await computePnl(req.query));
  } catch (err) { console.error(err); res.status(500).json({ error: err.message }); }
});

// Product Breakdown — per SKU, both channels, date filtered
app.get('/api/product-breakdown', async (req, res) => {
  const { from, to, channel = 'all', sort = 'gross_sales', dir = 'desc', brand, parent_asin } = req.query;
  const dateFrom = from || '2020-01-01';
  const dateTo = to || new Date().toISOString().split('T')[0];
  // Sorting happens in JS after fxRows is built (see below) — gross_profit, gross_margin_pct,
  // and product_contribution are computed post-query and don't exist as raw SQL columns, and
  // gross_sales/net_revenue/etc. are ambiguous to ORDER BY directly in the 'all' channel query
  // (both shopify_skus and amazon_skus CTEs expose same-named columns into the FROM scope).
  const validSorts = ['gross_sales', 'net_revenue', 'units_sold', 'total_refunded', 'units_refunded', 'total_discounts', 'gross_profit', 'gross_margin_pct', 'product_contribution'];
  const sortCol = validSorts.includes(sort) ? sort : 'gross_sales';
  const sortDir = dir === 'asc' ? 'ASC' : 'DESC';

  // Optional brand/parent_asin filter — restricts which SKUs are included
  const brandFilter = brand ? `AND sp.brand = '${brand.replace(/'/g, "''")}'` : '';
  const parentFilter = parent_asin ? `AND sp.parent_asin = '${parent_asin.replace(/'/g, "''")}'` : '';
  try {
    // Refunds by SKU, attributed by refund_date within selected range. Estimates
    // fee_commission_refunded/fee_refund_admin (prorated from the order line's original
    // commission, admin fee at the account's observed ~20% ratio) for refunds where the
    // monetary amount has posted but Amazon's commission-reversal fee event hasn't settled yet.
    const refundCte = `
      refunds_by_sku AS (
        SELECT olr.sku, SUM(olr.amount_refunded / vat_divisor(ao.shipping_country))::numeric AS total_refunded, SUM(COALESCE(olr.quantity_refunded,0))::int AS units_refunded,
          SUM((CASE WHEN olr.fee_commission_refunded > 0 THEN olr.fee_commission_refunded
            ELSE COALESCE(aol.fee_commission / NULLIF(aol.quantity, 0), 0) * olr.quantity_refunded END) / vat_divisor_seller())::numeric AS fee_commission_refunded,
          SUM((CASE WHEN olr.fee_refund_admin > 0 THEN olr.fee_refund_admin
            ELSE COALESCE(aol.fee_commission / NULLIF(aol.quantity, 0), 0) * olr.quantity_refunded * 0.2 END) / vat_divisor_seller())::numeric AS fee_refund_admin,
          SUM((CASE WHEN olr.fee_digital_services_refunded > 0 THEN olr.fee_digital_services_refunded
            ELSE COALESCE(aol.fee_digital_services / NULLIF(aol.quantity, 0), 0) * olr.quantity_refunded END) / vat_divisor_seller())::numeric AS fee_digital_services_refunded
        FROM amazon_order_line_refunds olr
        LEFT JOIN amazon_order_lines aol ON aol.amazon_order_id = olr.amazon_order_id AND aol.sku = olr.sku
        LEFT JOIN amazon_orders ao ON ao.amazon_order_id = olr.amazon_order_id
        WHERE olr.sku IS NOT NULL AND olr.refund_date::date BETWEEN $1 AND $2
        GROUP BY olr.sku
      ),
      shopify_refunds_by_sku AS (
        SELECT
          sol.sku,
          SUM(
            (st.amount * (sol.line_gross / NULLIF(order_totals.order_gross, 0))) / vat_divisor(so.shipping_country)
          )::numeric AS total_refunded,
          COUNT(DISTINCT st.shopify_transaction_id)::int AS units_refunded
        FROM shopify_transactions st
        JOIN shopify_order_lines sol ON sol.shopify_order_id = st.shopify_order_id
        LEFT JOIN shopify_orders so ON so.shopify_order_id = st.shopify_order_id
        JOIN (
          SELECT shopify_order_id, SUM(line_gross) AS order_gross
          FROM shopify_order_lines
          GROUP BY shopify_order_id
        ) order_totals ON order_totals.shopify_order_id = st.shopify_order_id
        WHERE st.kind = 'refund' AND st.status = 'success' AND st.transaction_date::date BETWEEN $1 AND $2
        GROUP BY sol.sku
      ),
      all_refunds_by_sku AS (
        SELECT sku,
          SUM(total_refunded)::numeric AS total_refunded,
          SUM(units_refunded)::int AS units_refunded
        FROM (
          SELECT sku, total_refunded, units_refunded FROM refunds_by_sku
          UNION ALL
          SELECT sku, total_refunded, units_refunded FROM shopify_refunds_by_sku
        ) combined GROUP BY sku
      ),
      -- COGS per SKU: weighted by quantity at the COGS rate active on each order date.
      -- NOT credited back for refunds here — a refund only reverses revenue, it doesn't mean
      -- the physical unit came back. The credit-back for genuine returns is a separate step
      -- below (returns_by_sku), keyed off amazon_customer_returns rather than amount_refunded.
      amazon_cogs AS (
        SELECT
          aol.sku,
          -- Itemized per-unit COGS (standard/freight/demurrage/quality/other), each falling back
          -- cogs_entries -> sku_parameters -> flat unit_cogs. Matches the P&L breakdown panel's
          -- calculation exactly (previously this used a flat unit_cogs-only shortcut, which caused
          -- the table row and the P&L panel to disagree on margin whenever itemized components
          -- were populated but didn't equal the flat unit_cogs value).
          SUM(aol.quantity * (
            COALESCE(
              NULLIF(ce.cogs_standard, 0), NULLIF(sp.cogs_standard, 0),
              CASE WHEN COALESCE(ce.cogs_standard,0)+COALESCE(ce.cogs_freight,0)+COALESCE(ce.cogs_demurrage,0)+COALESCE(ce.cogs_quality,0)+COALESCE(ce.cogs_other,0) = 0
                AND COALESCE(sp.cogs_standard,0)+COALESCE(sp.cogs_freight,0)+COALESCE(sp.cogs_demurrage,0)+COALESCE(sp.cogs_quality,0)+COALESCE(sp.cogs_other,0) = 0
                THEN COALESCE(ce.unit_cogs, sp.unit_cogs, 0) ELSE 0 END, 0)
            + COALESCE(NULLIF(ce.cogs_freight,   0), NULLIF(sp.cogs_freight,   0), 0)
            + COALESCE(NULLIF(ce.cogs_demurrage, 0), NULLIF(sp.cogs_demurrage, 0), 0)
            + COALESCE(NULLIF(ce.cogs_quality,   0), NULLIF(sp.cogs_quality,   0), 0)
            + COALESCE(NULLIF(ce.cogs_other,     0), NULLIF(sp.cogs_other,     0), 0)
          ))::numeric AS total_cogs_sold,
          SUM(aol.quantity)::int AS cogs_units,
          -- Includes giftwrap + shipping chargebacks (previously missing here, present in the
          -- P&L panel) — that gap alone could make the table's margin look better than reality.
          SUM((COALESCE(aol.fee_fba_fulfillment, 0) + COALESCE(aol.fee_commission, 0) +
              COALESCE(aol.fee_fixed_closing, 0) + COALESCE(aol.fee_variable_closing, 0) +
              COALESCE(aol.fee_digital_services, 0) + COALESCE(aol.fee_giftwrap_chargeback, 0) +
              COALESCE(aol.fee_shipping_chargeback, 0)) / vat_divisor_seller())::numeric AS total_fees
        FROM amazon_order_lines aol
        JOIN amazon_orders ao ON ao.amazon_order_id = aol.amazon_order_id
        LEFT JOIN sku_parameters sp ON sp.sku = aol.sku
        LEFT JOIN LATERAL (
          -- Convert itemized COGS from cogs_entries.cogs_currency to GBP at the exchange rate
          -- on the order date, so it lines up with GBP-denominated revenue below. No-op for GBP.
          SELECT
            ce0.cogs_standard  * COALESCE(fx.rate, 1) AS cogs_standard,
            ce0.cogs_freight   * COALESCE(fx.rate, 1) AS cogs_freight,
            ce0.cogs_demurrage * COALESCE(fx.rate, 1) AS cogs_demurrage,
            ce0.cogs_quality   * COALESCE(fx.rate, 1) AS cogs_quality,
            ce0.cogs_other     * COALESCE(fx.rate, 1) AS cogs_other,
            ce0.unit_cogs      * COALESCE(fx.rate, 1) AS unit_cogs
          FROM cogs_entries ce0
          LEFT JOIN LATERAL (
            SELECT rate FROM exchange_rates
            WHERE base_currency = ce0.cogs_currency AND target_currency = 'GBP'
              AND date <= ao.order_date::date
            ORDER BY date DESC LIMIT 1
          ) fx ON ce0.cogs_currency IS DISTINCT FROM 'GBP'
          WHERE ce0.sku = aol.sku
            AND ce0.effective_from <= ao.order_date::date
            AND (ce0.effective_to IS NULL OR ce0.effective_to >= ao.order_date::date)
          ORDER BY ce0.effective_from DESC LIMIT 1
        ) ce ON true
        WHERE ao.order_date::date BETWEEN $1 AND $2 AND ao.status != 'Canceled'
        GROUP BY aol.sku
      ),
      shopify_cogs AS (
        SELECT
          sol.sku,
          -- Same itemized COGS calc as amazon_cogs above, for consistency with the P&L panel.
          SUM(sol.quantity * (
            COALESCE(
              NULLIF(ce.cogs_standard, 0), NULLIF(sp.cogs_standard, 0),
              CASE WHEN COALESCE(ce.cogs_standard,0)+COALESCE(ce.cogs_freight,0)+COALESCE(ce.cogs_demurrage,0)+COALESCE(ce.cogs_quality,0)+COALESCE(ce.cogs_other,0) = 0
                AND COALESCE(sp.cogs_standard,0)+COALESCE(sp.cogs_freight,0)+COALESCE(sp.cogs_demurrage,0)+COALESCE(sp.cogs_quality,0)+COALESCE(sp.cogs_other,0) = 0
                THEN COALESCE(ce.unit_cogs, sp.unit_cogs, 0) ELSE 0 END, 0)
            + COALESCE(NULLIF(ce.cogs_freight,   0), NULLIF(sp.cogs_freight,   0), 0)
            + COALESCE(NULLIF(ce.cogs_demurrage, 0), NULLIF(sp.cogs_demurrage, 0), 0)
            + COALESCE(NULLIF(ce.cogs_quality,   0), NULLIF(sp.cogs_quality,   0), 0)
            + COALESCE(NULLIF(ce.cogs_other,     0), NULLIF(sp.cogs_other,     0), 0)
          ))::numeric AS total_cogs_sold,
          SUM(sol.quantity)::int AS cogs_units,
          -- MCF fees allocated proportionally by line revenue share within each order
          COALESCE(SUM(
            (mcf.fee_amount * (sol.line_gross / NULLIF(order_totals.order_gross, 0))) / vat_divisor_seller()
          ), 0)::numeric AS total_fees
        FROM shopify_order_lines sol
        LEFT JOIN sku_parameters sp ON sp.sku = sol.sku
        LEFT JOIN LATERAL (
          SELECT
            ce0.cogs_standard  * COALESCE(fx.rate, 1) AS cogs_standard,
            ce0.cogs_freight   * COALESCE(fx.rate, 1) AS cogs_freight,
            ce0.cogs_demurrage * COALESCE(fx.rate, 1) AS cogs_demurrage,
            ce0.cogs_quality   * COALESCE(fx.rate, 1) AS cogs_quality,
            ce0.cogs_other     * COALESCE(fx.rate, 1) AS cogs_other,
            ce0.unit_cogs      * COALESCE(fx.rate, 1) AS unit_cogs
          FROM cogs_entries ce0
          LEFT JOIN LATERAL (
            SELECT rate FROM exchange_rates
            WHERE base_currency = ce0.cogs_currency AND target_currency = 'GBP'
              AND date <= sol.order_date::date
            ORDER BY date DESC LIMIT 1
          ) fx ON ce0.cogs_currency IS DISTINCT FROM 'GBP'
          WHERE ce0.sku = sol.sku
            AND ce0.effective_from <= sol.order_date::date
            AND (ce0.effective_to IS NULL OR ce0.effective_to >= sol.order_date::date)
          ORDER BY ce0.effective_from DESC LIMIT 1
        ) ce ON true
        LEFT JOIN amazon_mcf_fees mcf ON mcf.shopify_order_id = sol.shopify_order_id
        LEFT JOIN (
          SELECT shopify_order_id, SUM(line_gross) AS order_gross
          FROM shopify_order_lines GROUP BY shopify_order_id
        ) order_totals ON order_totals.shopify_order_id = sol.shopify_order_id
        WHERE sol.order_date::date BETWEEN $1 AND $2
        GROUP BY sol.sku
      ),
      -- COGS credit-back for genuine physical returns - priced at the COGS rate active on the
      -- ORIGINAL order date (reversing at the same cost basis it was recorded at), but
      -- attributed to the matching REFUND's date rather than the physical return_date, so it
      -- lands in the same window as the revenue reversal it corresponds to (matches
      -- refunds_by_sku above). Each return is matched to its nearest-in-time refund event on
      -- the same order/sku. Amazon-only (amazon_customer_returns is sourced from an FBA-only
      -- report); a Shopify order fulfilled via MCF would ship back to an FBA fulfillment center
      -- too, but the returns report's order-id for those is the MCF fulfillment order id, not
      -- the Shopify order id, so it wouldn't join here even if present - out of scope for now.
      returns_by_sku AS (
        SELECT
          acr.sku,
          SUM(acr.quantity * (
            COALESCE(
              NULLIF(ce.cogs_standard, 0), NULLIF(sp.cogs_standard, 0),
              CASE WHEN COALESCE(ce.cogs_standard,0)+COALESCE(ce.cogs_freight,0)+COALESCE(ce.cogs_demurrage,0)+COALESCE(ce.cogs_quality,0)+COALESCE(ce.cogs_other,0) = 0
                AND COALESCE(sp.cogs_standard,0)+COALESCE(sp.cogs_freight,0)+COALESCE(sp.cogs_demurrage,0)+COALESCE(sp.cogs_quality,0)+COALESCE(sp.cogs_other,0) = 0
                THEN COALESCE(ce.unit_cogs, sp.unit_cogs, 0) ELSE 0 END, 0)
            + COALESCE(NULLIF(ce.cogs_freight,   0), NULLIF(sp.cogs_freight,   0), 0)
            + COALESCE(NULLIF(ce.cogs_demurrage, 0), NULLIF(sp.cogs_demurrage, 0), 0)
            + COALESCE(NULLIF(ce.cogs_quality,   0), NULLIF(sp.cogs_quality,   0), 0)
            + COALESCE(NULLIF(ce.cogs_other,     0), NULLIF(sp.cogs_other,     0), 0)
          ))::numeric AS total_cogs_returned,
          SUM(acr.quantity)::int AS units_returned
        FROM amazon_customer_returns acr
        JOIN amazon_orders ao ON ao.amazon_order_id = acr.amazon_order_id
        LEFT JOIN sku_parameters sp ON sp.sku = acr.sku
        LEFT JOIN LATERAL (
          SELECT olr.refund_date FROM amazon_order_line_refunds olr
          WHERE olr.amazon_order_id = acr.amazon_order_id AND olr.sku = acr.sku
          ORDER BY ABS(EXTRACT(EPOCH FROM (olr.refund_date - acr.return_date::timestamptz))) ASC
          LIMIT 1
        ) rf ON true
        LEFT JOIN LATERAL (
          SELECT
            ce0.cogs_standard  * COALESCE(fx.rate, 1) AS cogs_standard,
            ce0.cogs_freight   * COALESCE(fx.rate, 1) AS cogs_freight,
            ce0.cogs_demurrage * COALESCE(fx.rate, 1) AS cogs_demurrage,
            ce0.cogs_quality   * COALESCE(fx.rate, 1) AS cogs_quality,
            ce0.cogs_other     * COALESCE(fx.rate, 1) AS cogs_other,
            ce0.unit_cogs      * COALESCE(fx.rate, 1) AS unit_cogs
          FROM cogs_entries ce0
          LEFT JOIN LATERAL (
            SELECT rate FROM exchange_rates
            WHERE base_currency = ce0.cogs_currency AND target_currency = 'GBP'
              AND date <= ao.order_date::date
            ORDER BY date DESC LIMIT 1
          ) fx ON ce0.cogs_currency IS DISTINCT FROM 'GBP'
          WHERE ce0.sku = acr.sku
            AND ce0.effective_from <= ao.order_date::date
            AND (ce0.effective_to IS NULL OR ce0.effective_to >= ao.order_date::date)
          ORDER BY ce0.effective_from DESC LIMIT 1
        ) ce ON true
        WHERE COALESCE(rf.refund_date::date, acr.return_date) BETWEEN $1 AND $2
        GROUP BY acr.sku
      ),
      cogs_by_sku_raw AS (
        SELECT sku,
          SUM(total_cogs_sold)::numeric AS total_cogs_sold,
          SUM(total_fees)::numeric AS total_fees
        FROM (
          SELECT sku, total_cogs_sold, total_fees FROM amazon_cogs
          UNION ALL
          SELECT sku, total_cogs_sold, total_fees FROM shopify_cogs
        ) combined GROUP BY sku
      ),
      cogs_by_sku AS (
        SELECT r.sku,
          (r.total_cogs_sold - COALESCE(ret.total_cogs_returned, 0))::numeric AS total_cogs_sold,
          r.total_fees
        FROM cogs_by_sku_raw r
        LEFT JOIN returns_by_sku ret ON ret.sku = r.sku
      ),
      shopify_cogs_only AS (
        SELECT sku, total_cogs_sold, total_fees FROM shopify_cogs
      ),
      amazon_cogs_only AS (
        SELECT ac.sku,
          (ac.total_cogs_sold - COALESCE(ret.total_cogs_returned, 0))::numeric AS total_cogs_sold,
          ac.total_fees
        FROM amazon_cogs ac
        LEFT JOIN returns_by_sku ret ON ret.sku = ac.sku
      ),
      -- PPC spend/sales per SKU (Amazon Ads only) — pre-aggregated so the join below
      -- can't fan out the surrounding SUMs (see MCF fee bug for why this matters).
      ppc_by_sku AS (
        SELECT sku,
          SUM(cost / vat_divisor_seller())::numeric AS ppc_cost,
          SUM(sales_14d)::numeric AS ppc_sales,
          SUM(clicks)::int AS ppc_clicks,
          SUM(impressions)::int AS ppc_impressions,
          SUM(units_sold_clicks_14d)::int AS ppc_units
        FROM amazon_ppc_product_performance
        WHERE report_date BETWEEN $1 AND $2 AND sku IS NOT NULL
        GROUP BY sku
      ),
      -- Vine giveaway units per SKU (Amazon only - see v_amazon_vine_order_lines for the
      -- classification heuristic). Pre-aggregated for the same fan-out reason as ppc_by_sku.
      vine_by_sku AS (
        SELECT sku, SUM(quantity)::int AS vine_units
        FROM v_amazon_vine_order_lines
        WHERE order_date::date BETWEEN $1 AND $2
        GROUP BY sku
      )
    `;

    let result;
    if (channel === 'shopify') {
      result = await pool.query(`
        WITH ${refundCte},
        -- Pre-aggregated so a SKU refunded this period but ordered outside it (no rows in
        -- shopify_order_lines within range) can still FULL OUTER JOIN in as its own row,
        -- instead of its refund being silently dropped because nothing to attach it to
        -- existed - the exact gap that let a real refund show in P&L but not here.
        shopify_order_agg AS (
          SELECT
            sol.sku,
            MAX(sol.product_title) AS product_title,
            SUM(sol.quantity)::int AS units_sold,
            SUM((sol.unit_price * sol.quantity) / vat_divisor(so.shipping_country))::numeric(12,2) AS gross_sales,
            (SUM((sol.unit_price * sol.quantity) / vat_divisor(so.shipping_country)) - SUM((sol.discount_per_unit * sol.quantity) / vat_divisor(so.shipping_country)))::numeric(12,2) AS net_before_refunds,
            SUM((sol.discount_per_unit * sol.quantity) / vat_divisor(so.shipping_country))::numeric(12,2) AS total_discounts
          FROM shopify_order_lines sol
          LEFT JOIN shopify_orders so ON so.shopify_order_id = sol.shopify_order_id
          WHERE sol.order_date::date BETWEEN $1 AND $2
          GROUP BY sol.sku
        )
        SELECT
          COALESCE(o.sku, r.sku) AS sku,
          COALESCE(o.product_title, sp.product_name) AS product_title,
          NULL AS asin,
          sp.image_url,
          sp.brand,
          sp.parent_asin,
          'shopify' AS channels,
          COALESCE(o.units_sold, 0)::int AS units_sold,
          COALESCE(r.units_refunded, 0)::int AS units_refunded,
          COALESCE(o.gross_sales, 0)::numeric(12,2) AS gross_sales,
          (COALESCE(o.net_before_refunds, 0) - COALESCE(r.total_refunded, 0))::numeric(12,2) AS net_revenue,
          COALESCE(o.total_discounts, 0)::numeric(12,2) AS total_discounts,
          COALESCE(r.total_refunded, 0)::numeric(12,2) AS total_refunded,
          COALESCE(cogs.total_cogs_sold, 0)::numeric(12,2) AS total_cogs,
          COALESCE(cogs.total_fees, 0)::numeric(12,2) AS total_fees
        FROM shopify_order_agg o
        FULL OUTER JOIN shopify_refunds_by_sku r ON r.sku = o.sku
        LEFT JOIN sku_parameters sp ON sp.sku = COALESCE(o.sku, r.sku)
        LEFT JOIN shopify_cogs_only cogs ON cogs.sku = COALESCE(o.sku, r.sku)
        WHERE 1=1 ${brandFilter} ${parentFilter}
      `, [dateFrom, dateTo]);
    } else if (channel === 'amazon') {
      result = await pool.query(`
        WITH ${refundCte},
        -- Pre-aggregated order-line totals per SKU. Kept separate from the final SELECT
        -- so we can FULL OUTER JOIN against ppc_by_sku below — a SKU with ad spend but
        -- zero orders in range (wasted spend, no sales) still needs to show up as a row.
        amazon_order_agg AS (
          SELECT
            aol.sku,
            MAX(aol.title) AS product_title,
            MAX(aol.asin) AS asin,
            SUM(aol.quantity)::int AS units_sold,
            SUM(((COALESCE(NULLIF(aol.unit_price,0), lp.last_price, 0) * aol.quantity) + COALESCE(aol.shipping_price,0)) / vat_divisor(ao.shipping_country))::numeric(12,2) AS gross_sales,
            SUM((((COALESCE(NULLIF(aol.unit_price,0), lp.last_price, 0) * aol.quantity) + COALESCE(aol.shipping_price,0)) - COALESCE(aol.promotion_discount,0)) / vat_divisor(ao.shipping_country))::numeric(12,2) AS net_before_refunds,
            SUM(COALESCE(aol.promotion_discount,0) / vat_divisor(ao.shipping_country))::numeric(12,2) AS total_discounts
          FROM amazon_order_lines aol
          JOIN amazon_orders ao ON ao.amazon_order_id = aol.amazon_order_id
          LEFT JOIN v_sku_last_price lp ON lp.sku = aol.sku
          WHERE ao.order_date::date BETWEEN $1 AND $2 AND ao.status != 'Canceled'
          GROUP BY aol.sku
        )
        SELECT
          COALESCE(o.sku, ppc.sku, r.sku) AS sku,
          COALESCE(o.product_title, sp.product_name) AS product_title,
          COALESCE(o.asin, sp.asin) AS asin,
          sp.image_url,
          sp.brand,
          sp.parent_asin,
          'amazon' AS channels,
          COALESCE(o.units_sold, 0)::int AS units_sold,
          COALESCE(r.units_refunded, 0)::int AS units_refunded,
          COALESCE(o.gross_sales, 0)::numeric(12,2) AS gross_sales,
          (COALESCE(o.net_before_refunds, 0) - COALESCE(r.total_refunded, 0))::numeric(12,2) AS net_revenue,
          COALESCE(o.total_discounts, 0)::numeric(12,2) AS total_discounts,
          COALESCE(r.total_refunded, 0)::numeric(12,2) AS total_refunded,
          COALESCE(cogs.total_cogs_sold, 0)::numeric(12,2) AS total_cogs,
          -- Net commission reversal (credit) and refund admin fee (charge) into fees, both
          -- refund-date-scoped from refunds_by_sku — same reasoning as total_refunded above.
          (COALESCE(cogs.total_fees, 0) - COALESCE(r.fee_commission_refunded, 0) + COALESCE(r.fee_refund_admin, 0) - COALESCE(r.fee_digital_services_refunded, 0))::numeric(12,2) AS total_fees,
          COALESCE(ppc.ppc_cost, 0)::numeric(12,2) AS ppc_cost,
          COALESCE(ppc.ppc_sales, 0)::numeric(12,2) AS ppc_sales,
          COALESCE(ppc.ppc_units, 0)::int AS ppc_units,
          COALESCE(vine.vine_units, 0)::int AS vine_units
        FROM amazon_order_agg o
        FULL OUTER JOIN ppc_by_sku ppc ON ppc.sku = o.sku
        -- FULL OUTER so a SKU refunded this period but ordered outside it still surfaces as
        -- its own row, instead of the refund being silently dropped (same gap as the shopify
        -- branch above - the exact bug that let a real refund show in P&L but not here).
        FULL OUTER JOIN refunds_by_sku r ON r.sku = COALESCE(o.sku, ppc.sku)
        FULL OUTER JOIN vine_by_sku vine ON vine.sku = COALESCE(o.sku, ppc.sku, r.sku)
        LEFT JOIN sku_parameters sp ON sp.sku = COALESCE(o.sku, ppc.sku, r.sku, vine.sku)
        LEFT JOIN amazon_cogs_only cogs ON cogs.sku = COALESCE(o.sku, ppc.sku, r.sku, vine.sku)
        WHERE 1=1 ${brandFilter} ${parentFilter}
      `, [dateFrom, dateTo]);
    } else {
      result = await pool.query(`
        WITH ${refundCte},
        shopify_skus AS (
          SELECT
            sol.sku,
            MAX(sol.product_title) AS product_title,
            NULL AS asin,
            SUM(sol.quantity)::int AS units_sold,
            SUM((sol.unit_price * sol.quantity) / vat_divisor(so.shipping_country))::numeric(12,2) AS gross_sales,
            SUM(((sol.unit_price * sol.quantity) - (sol.discount_per_unit * sol.quantity)) / vat_divisor(so.shipping_country))::numeric(12,2) AS net_revenue,
            SUM((sol.discount_per_unit * sol.quantity) / vat_divisor(so.shipping_country))::numeric(12,2) AS total_discounts
          FROM shopify_order_lines sol
          LEFT JOIN shopify_orders so ON so.shopify_order_id = sol.shopify_order_id
          WHERE sol.order_date::date BETWEEN $1 AND $2
          GROUP BY sol.sku
        ),
        amazon_skus AS (
          SELECT
            aol.sku,
            MAX(aol.title) AS product_title,
            MAX(aol.asin) AS asin,
            SUM(aol.quantity)::int AS units_sold,
            SUM(((COALESCE(NULLIF(aol.unit_price,0), lp.last_price, 0) * aol.quantity) + COALESCE(aol.shipping_price,0)) / vat_divisor(ao.shipping_country))::numeric(12,2) AS gross_sales,
            SUM((((COALESCE(NULLIF(aol.unit_price,0), lp.last_price, 0) * aol.quantity) + COALESCE(aol.shipping_price,0)) - COALESCE(aol.promotion_discount,0)) / vat_divisor(ao.shipping_country))::numeric(12,2) AS net_revenue,
            SUM(COALESCE(aol.promotion_discount,0) / vat_divisor(ao.shipping_country))::numeric(12,2) AS total_discounts
          FROM amazon_order_lines aol
          JOIN amazon_orders ao ON ao.amazon_order_id = aol.amazon_order_id
          LEFT JOIN v_sku_last_price lp ON lp.sku = aol.sku
          WHERE ao.order_date::date BETWEEN $1 AND $2 AND ao.status != 'Canceled'
          GROUP BY aol.sku
        )
        SELECT
          COALESCE(s.sku, a.sku, ppc.sku, ra.sku, rs.sku) AS sku,
          COALESCE(a.product_title, s.product_title, sp.product_name) AS product_title,
          COALESCE(a.asin, sp.asin) AS asin,
          sp.image_url,
          sp.brand,
          sp.parent_asin,
          CASE
            WHEN (s.sku IS NOT NULL OR rs.sku IS NOT NULL) AND (a.sku IS NOT NULL OR ra.sku IS NOT NULL) THEN 'both'
            WHEN (s.sku IS NOT NULL OR rs.sku IS NOT NULL) THEN 'shopify'
            ELSE 'amazon'
          END AS channels,
          (COALESCE(s.units_sold, 0) + COALESCE(a.units_sold, 0))::int AS units_sold,
          (COALESCE(ra.units_refunded, 0) + COALESCE(rs.units_refunded, 0))::int AS units_refunded,
          (COALESCE(s.gross_sales, 0) + COALESCE(a.gross_sales, 0))::numeric(12,2) AS gross_sales,
          (COALESCE(s.net_revenue, 0) + COALESCE(a.net_revenue, 0) - COALESCE(ra.total_refunded, 0) - COALESCE(rs.total_refunded, 0))::numeric(12,2) AS net_revenue,
          (COALESCE(s.total_discounts, 0) + COALESCE(a.total_discounts, 0))::numeric(12,2) AS total_discounts,
          (COALESCE(ra.total_refunded, 0) + COALESCE(rs.total_refunded, 0))::numeric(12,2) AS total_refunded,
          COALESCE(cogs.total_cogs_sold, 0)::numeric(12,2) AS total_cogs,
          -- Net commission reversal (credit) and refund admin fee (charge) into fees, both
          -- refund-date-scoped from refunds_by_sku (Amazon-only) — same reasoning as
          -- total_refunded above.
          (COALESCE(cogs.total_fees, 0) - COALESCE(ra.fee_commission_refunded, 0) + COALESCE(ra.fee_refund_admin, 0) - COALESCE(ra.fee_digital_services_refunded, 0))::numeric(12,2) AS total_fees,
          COALESCE(ppc.ppc_cost, 0)::numeric(12,2) AS ppc_cost,
          COALESCE(ppc.ppc_sales, 0)::numeric(12,2) AS ppc_sales,
          COALESCE(ppc.ppc_units, 0)::int AS ppc_units,
          COALESCE(vine.vine_units, 0)::int AS vine_units
        FROM shopify_skus s
        FULL OUTER JOIN amazon_skus a ON a.sku = s.sku
        -- FULL OUTER so a SKU with ad spend but zero orders anywhere (no Shopify, no
        -- Amazon sale) still surfaces as its own row instead of disappearing entirely.
        FULL OUTER JOIN ppc_by_sku ppc ON ppc.sku = COALESCE(s.sku, a.sku)
        -- FULL OUTER (and split by channel, not the pre-combined all_refunds_by_sku) so a SKU
        -- refunded this period but ordered outside it still surfaces as its own row with the
        -- right channel badge - the exact gap that let a real refund show in P&L but not here.
        FULL OUTER JOIN refunds_by_sku ra ON ra.sku = COALESCE(s.sku, a.sku, ppc.sku)
        FULL OUTER JOIN shopify_refunds_by_sku rs ON rs.sku = COALESCE(s.sku, a.sku, ppc.sku, ra.sku)
        FULL OUTER JOIN vine_by_sku vine ON vine.sku = COALESCE(s.sku, a.sku, ppc.sku, ra.sku, rs.sku)
        LEFT JOIN sku_parameters sp ON sp.sku = COALESCE(s.sku, a.sku, ppc.sku, ra.sku, rs.sku, vine.sku)
        LEFT JOIN cogs_by_sku cogs ON cogs.sku = COALESCE(s.sku, a.sku, ppc.sku, ra.sku, rs.sku, vine.sku)
        WHERE 1=1 ${brandFilter} ${parentFilter}
      `, [dateFrom, dateTo]);
    }
    // FX conversion — apply period average rate to all monetary fields
    const reportingCurrency = await getReportingCurrency();
    const fxRate = await getPeriodRate('GBP', reportingCurrency, dateFrom, dateTo);
    const fxRows = result.rows.map(r => {
      const netRevenue     = parseFloat(r.net_revenue     || 0) * fxRate;
      const grossSales     = parseFloat(r.gross_sales     || 0) * fxRate;
      const totalDiscounts = parseFloat(r.total_discounts || 0) * fxRate;
      const totalRefunded  = parseFloat(r.total_refunded  || 0) * fxRate;
      const totalCogs      = parseFloat(r.total_cogs      || 0) * fxRate;
      // Shopify orders have no FBA/Amazon fees — only apply fees for Amazon or both-channel rows
      const totalFees      = r.channels === 'shopify' ? 0 : parseFloat(r.total_fees || 0) * fxRate;
      // PPC is Amazon Ads only — shopify-only rows never have spend here
      const ppcCost        = r.channels === 'shopify' ? 0 : parseFloat(r.ppc_cost  || 0) * fxRate;
      const ppcSales       = r.channels === 'shopify' ? 0 : parseFloat(r.ppc_sales || 0) * fxRate;
      const ppcUnits       = r.channels === 'shopify' ? 0 : parseInt(r.ppc_units || 0, 10);
      // Vine giveaway units — Amazon/FBA only, same reasoning as ppcUnits above.
      const vineUnits      = r.channels === 'shopify' ? 0 : parseInt(r.vine_units || 0, 10);
      // Gross Profit (= Gross Margin) = Net Revenue − COGS − FBA fulfillment − listing fees
      const grossProfit    = netRevenue - totalCogs - totalFees;
      const grossMarginPct = netRevenue > 0 ? (grossProfit / netRevenue * 100) : 0;
      // Product Contribution = Gross Margin − PPC spend — the true bottom line once ad cost is included.
      const productContribution = grossProfit - ppcCost;
      // ACOS = ad spend / ad-attributed sales. ROAS = the inverse. TACOS = ad spend / total net revenue.
      const acos = ppcSales > 0 ? (ppcCost / ppcSales * 100) : 0;
      const roas = ppcCost > 0 ? (ppcSales / ppcCost) : 0;
      const tacos = netRevenue > 0 ? (ppcCost / netRevenue * 100) : 0;
      return {
        ...r,
        gross_sales:          grossSales.toFixed(2),
        net_revenue:          netRevenue.toFixed(2),
        total_discounts:      totalDiscounts.toFixed(2),
        total_refunded:       totalRefunded.toFixed(2),
        total_cogs:           totalCogs.toFixed(2),
        total_fees:           totalFees.toFixed(2),
        gross_profit:         grossProfit.toFixed(2),
        gross_margin_pct:     grossMarginPct.toFixed(1),
        product_contribution: productContribution.toFixed(2),
        ppc_cost:             ppcCost.toFixed(2),
        ppc_sales:            ppcSales.toFixed(2),
        ppc_units:            ppcUnits,
        vine_units:           vineUnits,
        acos:                 acos.toFixed(1),
        roas:                 roas.toFixed(2),
        tacos:                tacos.toFixed(1),
      };
    });
    // Sort here in JS (not SQL) — gross_profit/gross_margin_pct/product_contribution are
    // computed above and don't exist as raw columns, and gross_sales etc. are ambiguous to
    // ORDER BY directly in the 'all' channel query.
    const sortMult = sortDir === 'ASC' ? 1 : -1;
    fxRows.sort((a, b) => (parseFloat(a[sortCol] || 0) - parseFloat(b[sortCol] || 0)) * sortMult);
    res.json(fxRows);
  } catch (err) { console.error(err); res.status(500).json({ error: err.message }); }
});
// Product Breakdown — P&L breakdown for a single SKU + country
app.get('/api/product-breakdown/pnl/:sku', async (req, res) => {
  const { sku } = req.params;
  const { from, to, country, channel = 'all' } = req.query;
  const dateFrom = from || '2020-01-01';
  const dateTo = to || new Date().toISOString().split('T')[0];
  const countryFilter = country && country !== 'all'
    ? (country === 'Unknown' ? `AND COALESCE(ao.shipping_country, 'Unknown') = 'Unknown'` : `AND ao.shipping_country = '${country.replace(/'/g,"''")}'`)
    : '';
  const countryFilterShopify = country && country !== 'all'
    ? (country === 'Unknown' ? `AND COALESCE(so.shipping_country, 'Unknown') = 'Unknown'` : `AND so.shipping_country = '${country.replace(/'/g,"''")}'`)
    : '';

  const includeAmazon  = channel !== 'shopify';
  const includeShopify = channel !== 'amazon';
  try {
    const amzResult = includeAmazon ? await pool.query(`
      SELECT
        SUM(((COALESCE(NULLIF(aol.unit_price,0), lp.last_price, 0) * aol.quantity) + COALESCE(aol.shipping_price,0)) / vat_divisor(ao.shipping_country))::numeric AS gross_sales,
        SUM(COALESCE(aol.promotion_discount, 0) / vat_divisor(ao.shipping_country))::numeric AS discounts,
        SUM(COALESCE(aol.fee_commission, 0) / vat_divisor_seller())::numeric AS fee_commission,
        SUM(COALESCE(aol.fee_fba_fulfillment, 0) / vat_divisor_seller())::numeric AS fee_fba_fulfillment,
        SUM(COALESCE(aol.fee_fixed_closing, 0) / vat_divisor_seller())::numeric AS fee_fixed_closing,
        SUM(COALESCE(aol.fee_variable_closing, 0) / vat_divisor_seller())::numeric AS fee_variable_closing,
        SUM(COALESCE(aol.fee_digital_services, 0) / vat_divisor_seller())::numeric AS fee_digital_services,
        SUM(COALESCE(aol.fee_giftwrap_chargeback, 0) / vat_divisor_seller())::numeric AS fee_giftwrap,
        SUM(COALESCE(aol.fee_shipping_chargeback, 0) / vat_divisor_seller())::numeric AS fee_shipping_chargeback,
        SUM(aol.quantity)::int AS units_sold,
        BOOL_OR(aol.is_estimated_fee) AS has_estimated_fees
      FROM amazon_order_lines aol
      JOIN amazon_orders ao ON ao.amazon_order_id = aol.amazon_order_id
      LEFT JOIN v_sku_last_price lp ON lp.sku = aol.sku
      WHERE aol.sku = $1 AND ao.order_date::date BETWEEN $2 AND $3 AND ao.status != 'Canceled' ${countryFilter}
    `, [sku, dateFrom, dateTo]) : { rows: [{}] };

    const shpResult = includeShopify ? await pool.query(`
      SELECT
        SUM((sol.unit_price * sol.quantity) / vat_divisor(so.shipping_country))::numeric AS gross_sales,
        SUM((sol.discount_per_unit * sol.quantity) / vat_divisor(so.shipping_country))::numeric AS discounts,
        SUM(sol.quantity)::int AS units_sold,
        -- MCF fees proportionally allocated by revenue share
        COALESCE(SUM(
          (mcf.fee_amount * (sol.line_gross / NULLIF(order_totals.order_gross, 0))) / vat_divisor_seller()
        ), 0)::numeric AS mcf_fees
      FROM shopify_order_lines sol
      JOIN shopify_orders so ON so.shopify_order_id = sol.shopify_order_id
      LEFT JOIN amazon_mcf_fees mcf ON mcf.shopify_order_id = sol.shopify_order_id
      LEFT JOIN (
        SELECT shopify_order_id, SUM(line_gross) AS order_gross
        FROM shopify_order_lines GROUP BY shopify_order_id
      ) order_totals ON order_totals.shopify_order_id = sol.shopify_order_id
      WHERE sol.sku = $1 AND sol.order_date::date BETWEEN $2 AND $3 ${countryFilterShopify}
    `, [sku, dateFrom, dateTo]) : { rows: [{}] };

    const refundResult = await pool.query(`
      SELECT COALESCE(SUM(amount_refunded / vat_divisor(shipping_country)), 0)::numeric AS total_refunded
      FROM v_refunds_by_date
      WHERE sku = $1 AND refund_date::date BETWEEN $2 AND $3
        ${!includeAmazon ? `AND channel != 'amazon'` : ''}
        ${!includeShopify ? `AND channel != 'shopify'` : ''}
    `, [sku, dateFrom, dateTo]);

    // Commission reversal / refund admin fee, refund-date-scoped (same table/date basis as
    // refundResult above) — lives on amazon_order_line_refunds, not the v_refunds_by_date view
    // (which we don't have DDL access to alter), so queried separately. Amazon-only.
    //
    // Estimates fee_commission_refunded/fee_refund_admin (prorated from the order line's
    // original commission, admin fee at the account's observed ~20% ratio) for refunds where
    // the monetary amount has posted but Amazon's commission-reversal fee event hasn't settled
    // yet — flagged via has_estimated so it feeds the same EST badge as is_estimated_fee.
    const refundFeesResult = includeAmazon ? await pool.query(`
      SELECT
        COALESCE(SUM((CASE WHEN olr.fee_commission_refunded > 0 THEN olr.fee_commission_refunded
          ELSE COALESCE(aol.fee_commission / NULLIF(aol.quantity, 0), 0) * olr.quantity_refunded END) / vat_divisor_seller()), 0)::numeric AS fee_commission_refunded,
        COALESCE(SUM((CASE WHEN olr.fee_refund_admin > 0 THEN olr.fee_refund_admin
          ELSE COALESCE(aol.fee_commission / NULLIF(aol.quantity, 0), 0) * olr.quantity_refunded * 0.2 END) / vat_divisor_seller()), 0)::numeric AS fee_refund_admin,
        COALESCE(SUM((CASE WHEN olr.fee_digital_services_refunded > 0 THEN olr.fee_digital_services_refunded
          ELSE COALESCE(aol.fee_digital_services / NULLIF(aol.quantity, 0), 0) * olr.quantity_refunded END) / vat_divisor_seller()), 0)::numeric AS fee_digital_services_refunded,
        BOOL_OR(olr.amount_refunded > 0 AND COALESCE(olr.fee_commission_refunded, 0) = 0) AS has_estimated
      FROM amazon_order_line_refunds olr
      LEFT JOIN amazon_order_lines aol ON aol.amazon_order_id = olr.amazon_order_id AND aol.sku = olr.sku
      WHERE olr.sku = $1 AND olr.refund_date::date BETWEEN $2 AND $3
    `, [sku, dateFrom, dateTo]) : { rows: [{ fee_commission_refunded: 0, fee_refund_admin: 0, fee_digital_services_refunded: 0, has_estimated: false }] };

    // PPC spend/sales for this SKU — Amazon Ads only, single-table aggregate (no join fanout risk)
    const ppcResult = includeAmazon ? await pool.query(`
      SELECT COALESCE(SUM(cost / vat_divisor_seller()), 0)::numeric AS ppc_cost, COALESCE(SUM(sales_14d), 0)::numeric AS ppc_sales
      FROM amazon_ppc_product_performance
      WHERE sku = $1 AND report_date BETWEEN $2 AND $3
    `, [sku, dateFrom, dateTo]) : { rows: [{ ppc_cost: 0, ppc_sales: 0 }] };

    // Date-matched COGS: sum per order using cogs_entries active on order date
    const cogsRows = [];
    if (includeAmazon) {
      const r = await pool.query(`
        SELECT
          SUM(aol.quantity * COALESCE(
            NULLIF(ce.cogs_standard, 0), NULLIF(sp.cogs_standard, 0),
            CASE WHEN COALESCE(ce.cogs_standard,0)+COALESCE(ce.cogs_freight,0)+COALESCE(ce.cogs_demurrage,0)+COALESCE(ce.cogs_quality,0)+COALESCE(ce.cogs_other,0) = 0
              AND COALESCE(sp.cogs_standard,0)+COALESCE(sp.cogs_freight,0)+COALESCE(sp.cogs_demurrage,0)+COALESCE(sp.cogs_quality,0)+COALESCE(sp.cogs_other,0) = 0
              THEN COALESCE(ce.unit_cogs, sp.unit_cogs, 0) ELSE 0 END, 0))::numeric AS cogs_standard,
          SUM(aol.quantity * COALESCE(NULLIF(ce.cogs_freight,   0), NULLIF(sp.cogs_freight,   0), 0))::numeric AS cogs_freight,
          SUM(aol.quantity * COALESCE(NULLIF(ce.cogs_demurrage, 0), NULLIF(sp.cogs_demurrage, 0), 0))::numeric AS cogs_demurrage,
          SUM(aol.quantity * COALESCE(NULLIF(ce.cogs_quality,   0), NULLIF(sp.cogs_quality,   0), 0))::numeric AS cogs_quality,
          SUM(aol.quantity * COALESCE(NULLIF(ce.cogs_other,     0), NULLIF(sp.cogs_other,     0), 0))::numeric AS cogs_other
        FROM amazon_order_lines aol
        JOIN amazon_orders ao ON ao.amazon_order_id = aol.amazon_order_id
        LEFT JOIN sku_parameters sp ON sp.sku = aol.sku
        LEFT JOIN LATERAL (
          -- Convert itemized COGS from cogs_entries.cogs_currency to GBP at the exchange rate
          -- on the order date, so it lines up with GBP-denominated revenue below. No-op for GBP.
          SELECT
            ce0.cogs_standard  * COALESCE(fx.rate, 1) AS cogs_standard,
            ce0.cogs_freight   * COALESCE(fx.rate, 1) AS cogs_freight,
            ce0.cogs_demurrage * COALESCE(fx.rate, 1) AS cogs_demurrage,
            ce0.cogs_quality   * COALESCE(fx.rate, 1) AS cogs_quality,
            ce0.cogs_other     * COALESCE(fx.rate, 1) AS cogs_other,
            ce0.unit_cogs      * COALESCE(fx.rate, 1) AS unit_cogs
          FROM cogs_entries ce0
          LEFT JOIN LATERAL (
            SELECT rate FROM exchange_rates
            WHERE base_currency = ce0.cogs_currency AND target_currency = 'GBP'
              AND date <= ao.order_date::date
            ORDER BY date DESC LIMIT 1
          ) fx ON ce0.cogs_currency IS DISTINCT FROM 'GBP'
          WHERE ce0.sku = aol.sku AND ce0.effective_from <= ao.order_date::date
            AND (ce0.effective_to IS NULL OR ce0.effective_to >= ao.order_date::date)
          ORDER BY ce0.effective_from DESC LIMIT 1
        ) ce ON true
        WHERE aol.sku = $1 AND ao.order_date::date BETWEEN $2 AND $3 AND ao.status != 'Canceled' ${countryFilter}
      `, [sku, dateFrom, dateTo]);
      if (r.rows[0]) cogsRows.push(r.rows[0]);
    }
    if (includeShopify) {
      const r = await pool.query(`
        SELECT
          SUM(sol.quantity * COALESCE(
            NULLIF(ce.cogs_standard, 0), NULLIF(sp.cogs_standard, 0),
            CASE WHEN COALESCE(ce.cogs_standard,0)+COALESCE(ce.cogs_freight,0)+COALESCE(ce.cogs_demurrage,0)+COALESCE(ce.cogs_quality,0)+COALESCE(ce.cogs_other,0) = 0
              AND COALESCE(sp.cogs_standard,0)+COALESCE(sp.cogs_freight,0)+COALESCE(sp.cogs_demurrage,0)+COALESCE(sp.cogs_quality,0)+COALESCE(sp.cogs_other,0) = 0
              THEN COALESCE(ce.unit_cogs, sp.unit_cogs, 0) ELSE 0 END, 0))::numeric AS cogs_standard,
          SUM(sol.quantity * COALESCE(NULLIF(ce.cogs_freight,   0), NULLIF(sp.cogs_freight,   0), 0))::numeric AS cogs_freight,
          SUM(sol.quantity * COALESCE(NULLIF(ce.cogs_demurrage, 0), NULLIF(sp.cogs_demurrage, 0), 0))::numeric AS cogs_demurrage,
          SUM(sol.quantity * COALESCE(NULLIF(ce.cogs_quality,   0), NULLIF(sp.cogs_quality,   0), 0))::numeric AS cogs_quality,
          SUM(sol.quantity * COALESCE(NULLIF(ce.cogs_other,     0), NULLIF(sp.cogs_other,     0), 0))::numeric AS cogs_other
        FROM shopify_order_lines sol
        JOIN shopify_orders so ON so.shopify_order_id = sol.shopify_order_id
        LEFT JOIN sku_parameters sp ON sp.sku = sol.sku
        LEFT JOIN LATERAL (
          SELECT
            ce0.cogs_standard  * COALESCE(fx.rate, 1) AS cogs_standard,
            ce0.cogs_freight   * COALESCE(fx.rate, 1) AS cogs_freight,
            ce0.cogs_demurrage * COALESCE(fx.rate, 1) AS cogs_demurrage,
            ce0.cogs_quality   * COALESCE(fx.rate, 1) AS cogs_quality,
            ce0.cogs_other     * COALESCE(fx.rate, 1) AS cogs_other,
            ce0.unit_cogs      * COALESCE(fx.rate, 1) AS unit_cogs
          FROM cogs_entries ce0
          LEFT JOIN LATERAL (
            SELECT rate FROM exchange_rates
            WHERE base_currency = ce0.cogs_currency AND target_currency = 'GBP'
              AND date <= sol.order_date::date
            ORDER BY date DESC LIMIT 1
          ) fx ON ce0.cogs_currency IS DISTINCT FROM 'GBP'
          WHERE ce0.sku = sol.sku AND ce0.effective_from <= sol.order_date::date
            AND (ce0.effective_to IS NULL OR ce0.effective_to >= sol.order_date::date)
          ORDER BY ce0.effective_from DESC LIMIT 1
        ) ce ON true
        WHERE sol.sku = $1 AND sol.order_date::date BETWEEN $2 AND $3 ${countryFilterShopify}
      `, [sku, dateFrom, dateTo]);
      if (r.rows[0]) cogsRows.push(r.rows[0]);
    }
    const cogsResult = { rows: cogsRows };

    // COGS credit-back for genuine physical returns only (amazon_customer_returns), not every
    // refund — attributed to the matching refund's date (nearest-in-time refund event on the
    // same order/sku), priced at the COGS rate active on the original order date. See the
    // equivalent query in /api/pnl for the full rationale.
    const returnsCogsResult = includeAmazon ? await pool.query(`
      SELECT COALESCE(SUM(acr.quantity * (
        COALESCE(
          NULLIF(ce.cogs_standard, 0), NULLIF(sp.cogs_standard, 0),
          CASE WHEN COALESCE(ce.cogs_standard,0)+COALESCE(ce.cogs_freight,0)+COALESCE(ce.cogs_demurrage,0)+COALESCE(ce.cogs_quality,0)+COALESCE(ce.cogs_other,0) = 0
            AND COALESCE(sp.cogs_standard,0)+COALESCE(sp.cogs_freight,0)+COALESCE(sp.cogs_demurrage,0)+COALESCE(sp.cogs_quality,0)+COALESCE(sp.cogs_other,0) = 0
            THEN COALESCE(ce.unit_cogs, sp.unit_cogs, 0) ELSE 0 END, 0)
        + COALESCE(NULLIF(ce.cogs_freight,   0), NULLIF(sp.cogs_freight,   0), 0)
        + COALESCE(NULLIF(ce.cogs_demurrage, 0), NULLIF(sp.cogs_demurrage, 0), 0)
        + COALESCE(NULLIF(ce.cogs_quality,   0), NULLIF(sp.cogs_quality,   0), 0)
        + COALESCE(NULLIF(ce.cogs_other,     0), NULLIF(sp.cogs_other,     0), 0)
      )), 0)::numeric AS total_cogs_returned
      FROM amazon_customer_returns acr
      JOIN amazon_orders ao ON ao.amazon_order_id = acr.amazon_order_id
      LEFT JOIN sku_parameters sp ON sp.sku = acr.sku
      LEFT JOIN LATERAL (
        SELECT olr.refund_date FROM amazon_order_line_refunds olr
        WHERE olr.amazon_order_id = acr.amazon_order_id AND olr.sku = acr.sku
        ORDER BY ABS(EXTRACT(EPOCH FROM (olr.refund_date - acr.return_date::timestamptz))) ASC
        LIMIT 1
      ) rf ON true
      LEFT JOIN LATERAL (
        SELECT
          ce0.cogs_standard  * COALESCE(fx.rate, 1) AS cogs_standard,
          ce0.cogs_freight   * COALESCE(fx.rate, 1) AS cogs_freight,
          ce0.cogs_demurrage * COALESCE(fx.rate, 1) AS cogs_demurrage,
          ce0.cogs_quality   * COALESCE(fx.rate, 1) AS cogs_quality,
          ce0.cogs_other     * COALESCE(fx.rate, 1) AS cogs_other,
          ce0.unit_cogs      * COALESCE(fx.rate, 1) AS unit_cogs
        FROM cogs_entries ce0
        LEFT JOIN LATERAL (
          SELECT rate FROM exchange_rates
          WHERE base_currency = ce0.cogs_currency AND target_currency = 'GBP'
            AND date <= ao.order_date::date
          ORDER BY date DESC LIMIT 1
        ) fx ON ce0.cogs_currency IS DISTINCT FROM 'GBP'
        WHERE ce0.sku = acr.sku AND ce0.effective_from <= ao.order_date::date
          AND (ce0.effective_to IS NULL OR ce0.effective_to >= ao.order_date::date)
        ORDER BY ce0.effective_from DESC LIMIT 1
      ) ce ON true
      WHERE acr.sku = $1 AND COALESCE(rf.refund_date::date, acr.return_date) BETWEEN $2 AND $3
    `, [sku, dateFrom, dateTo]) : { rows: [{ total_cogs_returned: 0 }] };

    const reportingCurrency = await getReportingCurrency();
    const fxRate = await getPeriodRate('GBP', reportingCurrency, dateFrom, dateTo);
    const sym = { GBP: '£', USD: '$', EUR: '€' }[reportingCurrency] || '£';
    const fx = (n) => ((parseFloat(n) || 0) * fxRate);

    const amz = amzResult.rows[0] || {};
    const shp = shpResult.rows[0] || {};
    const totalRefunded = fx(refundResult.rows[0]?.total_refunded || 0);
    const netUnits = parseInt(amz.units_sold || 0) + parseInt(shp.units_sold || 0);

    const grossSales = fx(amz.gross_sales || 0) + fx(shp.gross_sales || 0);
    const discounts  = fx(amz.discounts || 0) + fx(shp.discounts || 0);
    const netRevenue = grossSales - discounts - totalRefunded;

    const feeCommission      = fx(amz.fee_commission || 0);
    const feeFBA             = fx(amz.fee_fba_fulfillment || 0);
    const feeFixedClosing    = fx(amz.fee_fixed_closing || 0);
    const feeVariableClosing = fx(amz.fee_variable_closing || 0);
    const feeDigitalServices = fx(amz.fee_digital_services || 0);
    const feeGiftwrap        = fx(amz.fee_giftwrap || 0);
    const feeShipping        = fx(amz.fee_shipping_chargeback || 0);
    const feeMCF             = fx(shp.mcf_fees || 0);
    // Refund-date-scoped, unlike the fee sums above which are order-date-scoped — same
    // reasoning as totalRefunded vs. gross_sales. commissionRefunded is a credit (reduces
    // total cost); refundAdminFee is Amazon's ~20% cut of that reversal (adds to total cost).
    const commissionRefunded = fx(refundFeesResult.rows[0]?.fee_commission_refunded || 0);
    const refundAdminFee     = fx(refundFeesResult.rows[0]?.fee_refund_admin || 0);
    const digitalServicesRefunded = fx(refundFeesResult.rows[0]?.fee_digital_services_refunded || 0);
    const totalFees = feeCommission + feeFBA + feeFixedClosing + feeVariableClosing + feeDigitalServices + feeGiftwrap + feeShipping + feeMCF - commissionRefunded + refundAdminFee - digitalServicesRefunded;
    // True when any Amazon fee for this SKU/period is still an estimate (from /estimate-fees,
    // pending settlement via the Finances API) rather than a confirmed final amount.
    const hasEstimatedFees = amz.has_estimated_fees === true || refundFeesResult.rows[0]?.has_estimated === true;

    // Sum COGS components across both channels
    const cogsSt  = cogsResult.rows.reduce((s, r) => s + fx(r.cogs_standard  || 0), 0);
    const cogsFr  = cogsResult.rows.reduce((s, r) => s + fx(r.cogs_freight   || 0), 0);
    const cogsDem = cogsResult.rows.reduce((s, r) => s + fx(r.cogs_demurrage || 0), 0);
    const cogsQty = cogsResult.rows.reduce((s, r) => s + fx(r.cogs_quality   || 0), 0);
    const cogsOth = cogsResult.rows.reduce((s, r) => s + fx(r.cogs_other     || 0), 0);
    // Credit-back for genuine physical returns only, not every refund — see returnsCogsResult above.
    const cogsReturned = fx(returnsCogsResult.rows[0]?.total_cogs_returned || 0);
    const totalCogs = cogsSt + cogsFr + cogsDem + cogsQty + cogsOth - cogsReturned;

    // Gross Margin = Net Sales − Fees − COGS (before PPC).
    // Product Contribution = Gross Margin − PPC spend — the true bottom line once ad cost is included.
    const grossMargin = netRevenue - totalFees - totalCogs;
    const f = (n) => n.toFixed(2);

    const ppcCost = fx(ppcResult.rows[0]?.ppc_cost || 0);
    const productContribution = grossMargin - ppcCost;

    res.json({
      currency_symbol: sym,
      units: netUnits,
      revenue: {
        gross_sales: f(grossSales), discounts: f(-discounts),
        refunds: f(-totalRefunded), net_revenue: f(netRevenue),
      },
      fees: {
        commission:          f(-feeCommission),
        commission_refunded: f(commissionRefunded), // positive: a credit
        fba_fulfillment:     f(-feeFBA),
        fixed_closing:       f(-feeFixedClosing),
        variable_closing:    f(-feeVariableClosing),
        digital_services:    f(-feeDigitalServices + digitalServicesRefunded),
        giftwrap:            f(-feeGiftwrap),
        shipping_chargeback: f(-feeShipping),
        refund_admin_fee:    f(-refundAdminFee),
        mcf_fulfillment:     f(-feeMCF),
        total:               f(-totalFees),
        has_estimated:       hasEstimatedFees,
      },
      cogs: {
        standard:  f(-cogsSt),
        freight:   f(-cogsFr),
        demurrage: f(-cogsDem),
        quality:   f(-cogsQty),
        other:     f(-cogsOth),
        returned:  f(cogsReturned), // positive: a credit
        total:     f(-totalCogs),
      },
      gross_margin: f(grossMargin),
      ppc: {
        spend: f(-ppcCost),
      },
      product_contribution: f(productContribution),
      has_cogs: totalCogs > 0 || cogsReturned > 0,
      // totalFees can net to <= 0 when a refund's commission credit outweighs the period's
      // other fees — check the components too so that case still shows the fee breakdown
      // instead of hiding a real commission_refunded/refund_admin_fee amount.
      has_fees: totalFees > 0 || commissionRefunded > 0 || refundAdminFee > 0,
      has_ppc: ppcCost > 0,
    });
  } catch (err) { console.error(err); res.status(500).json({ error: err.message }); }
});

// Blended P&L across every SKU currently visible in Product Breakdown (respecting whatever
// brand/parent_asin/channel/date filters are active) - same Gross Sales -> Discounts -> Refunds
// -> Net Sales -> COGS -> Fees -> Gross Margin -> PPC -> Product Contribution structure as the
// per-SKU breakdown panel above, just without a sku filter and with brand/parent_asin instead.
app.get('/api/product-breakdown/pnl-blended', async (req, res) => {
  const { from, to, channel = 'all', brand, parent_asin } = req.query;
  const dateFrom = from || '2020-01-01';
  const dateTo = to || new Date().toISOString().split('T')[0];
  const esc = (s) => s.replace(/'/g, "''");
  const brandFilter = brand ? `AND sp.brand = '${esc(brand)}'` : '';
  const parentFilter = parent_asin ? `AND sp.parent_asin = '${esc(parent_asin)}'` : '';

  const includeAmazon  = channel !== 'shopify';
  const includeShopify = channel !== 'amazon';
  try {
    const amzResult = includeAmazon ? await pool.query(`
      SELECT
        SUM(((COALESCE(NULLIF(aol.unit_price,0), lp.last_price, 0) * aol.quantity) + COALESCE(aol.shipping_price,0)) / vat_divisor(ao.shipping_country))::numeric AS gross_sales,
        SUM(COALESCE(aol.promotion_discount, 0) / vat_divisor(ao.shipping_country))::numeric AS discounts,
        SUM(COALESCE(aol.fee_commission, 0) / vat_divisor_seller())::numeric AS fee_commission,
        SUM(COALESCE(aol.fee_fba_fulfillment, 0) / vat_divisor_seller())::numeric AS fee_fba_fulfillment,
        SUM(COALESCE(aol.fee_fixed_closing, 0) / vat_divisor_seller())::numeric AS fee_fixed_closing,
        SUM(COALESCE(aol.fee_variable_closing, 0) / vat_divisor_seller())::numeric AS fee_variable_closing,
        SUM(COALESCE(aol.fee_digital_services, 0) / vat_divisor_seller())::numeric AS fee_digital_services,
        SUM(COALESCE(aol.fee_giftwrap_chargeback, 0) / vat_divisor_seller())::numeric AS fee_giftwrap,
        SUM(COALESCE(aol.fee_shipping_chargeback, 0) / vat_divisor_seller())::numeric AS fee_shipping_chargeback,
        SUM(aol.quantity)::int AS units_sold,
        BOOL_OR(aol.is_estimated_fee) AS has_estimated_fees
      FROM amazon_order_lines aol
      JOIN amazon_orders ao ON ao.amazon_order_id = aol.amazon_order_id
      LEFT JOIN v_sku_last_price lp ON lp.sku = aol.sku
      LEFT JOIN sku_parameters sp ON sp.sku = aol.sku
      WHERE ao.order_date::date BETWEEN $1 AND $2 AND ao.status != 'Canceled' ${brandFilter} ${parentFilter}
    `, [dateFrom, dateTo]) : { rows: [{}] };

    const shpResult = includeShopify ? await pool.query(`
      SELECT
        SUM((sol.unit_price * sol.quantity) / vat_divisor(so.shipping_country))::numeric AS gross_sales,
        SUM((sol.discount_per_unit * sol.quantity) / vat_divisor(so.shipping_country))::numeric AS discounts,
        SUM(sol.quantity)::int AS units_sold,
        COALESCE(SUM(
          (mcf.fee_amount * (sol.line_gross / NULLIF(order_totals.order_gross, 0))) / vat_divisor_seller()
        ), 0)::numeric AS mcf_fees
      FROM shopify_order_lines sol
      JOIN shopify_orders so ON so.shopify_order_id = sol.shopify_order_id
      LEFT JOIN sku_parameters sp ON sp.sku = sol.sku
      LEFT JOIN amazon_mcf_fees mcf ON mcf.shopify_order_id = sol.shopify_order_id
      LEFT JOIN (
        SELECT shopify_order_id, SUM(line_gross) AS order_gross
        FROM shopify_order_lines GROUP BY shopify_order_id
      ) order_totals ON order_totals.shopify_order_id = sol.shopify_order_id
      WHERE sol.order_date::date BETWEEN $1 AND $2 ${brandFilter} ${parentFilter}
    `, [dateFrom, dateTo]) : { rows: [{}] };

    const refundResult = await pool.query(`
      SELECT COALESCE(SUM(v.amount_refunded / vat_divisor(v.shipping_country)), 0)::numeric AS total_refunded
      FROM v_refunds_by_date v
      LEFT JOIN sku_parameters sp ON sp.sku = v.sku
      WHERE v.refund_date::date BETWEEN $1 AND $2 ${brandFilter} ${parentFilter}
        ${!includeAmazon ? `AND v.channel != 'amazon'` : ''}
        ${!includeShopify ? `AND v.channel != 'shopify'` : ''}
    `, [dateFrom, dateTo]);

    const refundFeesResult = includeAmazon ? await pool.query(`
      SELECT
        COALESCE(SUM((CASE WHEN olr.fee_commission_refunded > 0 THEN olr.fee_commission_refunded
          ELSE COALESCE(aol.fee_commission / NULLIF(aol.quantity, 0), 0) * olr.quantity_refunded END) / vat_divisor_seller()), 0)::numeric AS fee_commission_refunded,
        COALESCE(SUM((CASE WHEN olr.fee_refund_admin > 0 THEN olr.fee_refund_admin
          ELSE COALESCE(aol.fee_commission / NULLIF(aol.quantity, 0), 0) * olr.quantity_refunded * 0.2 END) / vat_divisor_seller()), 0)::numeric AS fee_refund_admin,
        COALESCE(SUM((CASE WHEN olr.fee_digital_services_refunded > 0 THEN olr.fee_digital_services_refunded
          ELSE COALESCE(aol.fee_digital_services / NULLIF(aol.quantity, 0), 0) * olr.quantity_refunded END) / vat_divisor_seller()), 0)::numeric AS fee_digital_services_refunded,
        BOOL_OR(olr.amount_refunded > 0 AND COALESCE(olr.fee_commission_refunded, 0) = 0) AS has_estimated
      FROM amazon_order_line_refunds olr
      LEFT JOIN amazon_order_lines aol ON aol.amazon_order_id = olr.amazon_order_id AND aol.sku = olr.sku
      LEFT JOIN sku_parameters sp ON sp.sku = olr.sku
      WHERE olr.refund_date::date BETWEEN $1 AND $2 ${brandFilter} ${parentFilter}
    `, [dateFrom, dateTo]) : { rows: [{ fee_commission_refunded: 0, fee_refund_admin: 0, fee_digital_services_refunded: 0, has_estimated: false }] };

    const ppcResult = includeAmazon ? await pool.query(`
      SELECT COALESCE(SUM(p.cost / vat_divisor_seller()), 0)::numeric AS ppc_cost, COALESCE(SUM(p.sales_14d), 0)::numeric AS ppc_sales
      FROM amazon_ppc_product_performance p
      LEFT JOIN sku_parameters sp ON sp.sku = p.sku
      WHERE p.report_date BETWEEN $1 AND $2 ${brandFilter} ${parentFilter}
    `, [dateFrom, dateTo]) : { rows: [{ ppc_cost: 0, ppc_sales: 0 }] };

    const cogsRows = [];
    if (includeAmazon) {
      const r = await pool.query(`
        SELECT
          SUM(aol.quantity * COALESCE(
            NULLIF(ce.cogs_standard, 0), NULLIF(sp.cogs_standard, 0),
            CASE WHEN COALESCE(ce.cogs_standard,0)+COALESCE(ce.cogs_freight,0)+COALESCE(ce.cogs_demurrage,0)+COALESCE(ce.cogs_quality,0)+COALESCE(ce.cogs_other,0) = 0
              AND COALESCE(sp.cogs_standard,0)+COALESCE(sp.cogs_freight,0)+COALESCE(sp.cogs_demurrage,0)+COALESCE(sp.cogs_quality,0)+COALESCE(sp.cogs_other,0) = 0
              THEN COALESCE(ce.unit_cogs, sp.unit_cogs, 0) ELSE 0 END, 0))::numeric AS cogs_standard,
          SUM(aol.quantity * COALESCE(NULLIF(ce.cogs_freight,   0), NULLIF(sp.cogs_freight,   0), 0))::numeric AS cogs_freight,
          SUM(aol.quantity * COALESCE(NULLIF(ce.cogs_demurrage, 0), NULLIF(sp.cogs_demurrage, 0), 0))::numeric AS cogs_demurrage,
          SUM(aol.quantity * COALESCE(NULLIF(ce.cogs_quality,   0), NULLIF(sp.cogs_quality,   0), 0))::numeric AS cogs_quality,
          SUM(aol.quantity * COALESCE(NULLIF(ce.cogs_other,     0), NULLIF(sp.cogs_other,     0), 0))::numeric AS cogs_other
        FROM amazon_order_lines aol
        JOIN amazon_orders ao ON ao.amazon_order_id = aol.amazon_order_id
        LEFT JOIN sku_parameters sp ON sp.sku = aol.sku
        LEFT JOIN LATERAL (
          SELECT
            ce0.cogs_standard  * COALESCE(fx.rate, 1) AS cogs_standard,
            ce0.cogs_freight   * COALESCE(fx.rate, 1) AS cogs_freight,
            ce0.cogs_demurrage * COALESCE(fx.rate, 1) AS cogs_demurrage,
            ce0.cogs_quality   * COALESCE(fx.rate, 1) AS cogs_quality,
            ce0.cogs_other     * COALESCE(fx.rate, 1) AS cogs_other,
            ce0.unit_cogs      * COALESCE(fx.rate, 1) AS unit_cogs
          FROM cogs_entries ce0
          LEFT JOIN LATERAL (
            SELECT rate FROM exchange_rates
            WHERE base_currency = ce0.cogs_currency AND target_currency = 'GBP'
              AND date <= ao.order_date::date
            ORDER BY date DESC LIMIT 1
          ) fx ON ce0.cogs_currency IS DISTINCT FROM 'GBP'
          WHERE ce0.sku = aol.sku AND ce0.effective_from <= ao.order_date::date
            AND (ce0.effective_to IS NULL OR ce0.effective_to >= ao.order_date::date)
          ORDER BY ce0.effective_from DESC LIMIT 1
        ) ce ON true
        WHERE ao.order_date::date BETWEEN $1 AND $2 AND ao.status != 'Canceled' ${brandFilter} ${parentFilter}
      `, [dateFrom, dateTo]);
      if (r.rows[0]) cogsRows.push(r.rows[0]);
    }
    if (includeShopify) {
      const r = await pool.query(`
        SELECT
          SUM(sol.quantity * COALESCE(
            NULLIF(ce.cogs_standard, 0), NULLIF(sp.cogs_standard, 0),
            CASE WHEN COALESCE(ce.cogs_standard,0)+COALESCE(ce.cogs_freight,0)+COALESCE(ce.cogs_demurrage,0)+COALESCE(ce.cogs_quality,0)+COALESCE(ce.cogs_other,0) = 0
              AND COALESCE(sp.cogs_standard,0)+COALESCE(sp.cogs_freight,0)+COALESCE(sp.cogs_demurrage,0)+COALESCE(sp.cogs_quality,0)+COALESCE(sp.cogs_other,0) = 0
              THEN COALESCE(ce.unit_cogs, sp.unit_cogs, 0) ELSE 0 END, 0))::numeric AS cogs_standard,
          SUM(sol.quantity * COALESCE(NULLIF(ce.cogs_freight,   0), NULLIF(sp.cogs_freight,   0), 0))::numeric AS cogs_freight,
          SUM(sol.quantity * COALESCE(NULLIF(ce.cogs_demurrage, 0), NULLIF(sp.cogs_demurrage, 0), 0))::numeric AS cogs_demurrage,
          SUM(sol.quantity * COALESCE(NULLIF(ce.cogs_quality,   0), NULLIF(sp.cogs_quality,   0), 0))::numeric AS cogs_quality,
          SUM(sol.quantity * COALESCE(NULLIF(ce.cogs_other,     0), NULLIF(sp.cogs_other,     0), 0))::numeric AS cogs_other
        FROM shopify_order_lines sol
        JOIN shopify_orders so ON so.shopify_order_id = sol.shopify_order_id
        LEFT JOIN sku_parameters sp ON sp.sku = sol.sku
        LEFT JOIN LATERAL (
          SELECT
            ce0.cogs_standard  * COALESCE(fx.rate, 1) AS cogs_standard,
            ce0.cogs_freight   * COALESCE(fx.rate, 1) AS cogs_freight,
            ce0.cogs_demurrage * COALESCE(fx.rate, 1) AS cogs_demurrage,
            ce0.cogs_quality   * COALESCE(fx.rate, 1) AS cogs_quality,
            ce0.cogs_other     * COALESCE(fx.rate, 1) AS cogs_other,
            ce0.unit_cogs      * COALESCE(fx.rate, 1) AS unit_cogs
          FROM cogs_entries ce0
          LEFT JOIN LATERAL (
            SELECT rate FROM exchange_rates
            WHERE base_currency = ce0.cogs_currency AND target_currency = 'GBP'
              AND date <= sol.order_date::date
            ORDER BY date DESC LIMIT 1
          ) fx ON ce0.cogs_currency IS DISTINCT FROM 'GBP'
          WHERE ce0.sku = sol.sku AND ce0.effective_from <= sol.order_date::date
            AND (ce0.effective_to IS NULL OR ce0.effective_to >= sol.order_date::date)
          ORDER BY ce0.effective_from DESC LIMIT 1
        ) ce ON true
        WHERE sol.order_date::date BETWEEN $1 AND $2 ${brandFilter} ${parentFilter}
      `, [dateFrom, dateTo]);
      if (r.rows[0]) cogsRows.push(r.rows[0]);
    }
    const cogsResult = { rows: cogsRows };

    const returnsCogsResult = includeAmazon ? await pool.query(`
      SELECT COALESCE(SUM(acr.quantity * (
        COALESCE(
          NULLIF(ce.cogs_standard, 0), NULLIF(sp.cogs_standard, 0),
          CASE WHEN COALESCE(ce.cogs_standard,0)+COALESCE(ce.cogs_freight,0)+COALESCE(ce.cogs_demurrage,0)+COALESCE(ce.cogs_quality,0)+COALESCE(ce.cogs_other,0) = 0
            AND COALESCE(sp.cogs_standard,0)+COALESCE(sp.cogs_freight,0)+COALESCE(sp.cogs_demurrage,0)+COALESCE(sp.cogs_quality,0)+COALESCE(sp.cogs_other,0) = 0
            THEN COALESCE(ce.unit_cogs, sp.unit_cogs, 0) ELSE 0 END, 0)
        + COALESCE(NULLIF(ce.cogs_freight,   0), NULLIF(sp.cogs_freight,   0), 0)
        + COALESCE(NULLIF(ce.cogs_demurrage, 0), NULLIF(sp.cogs_demurrage, 0), 0)
        + COALESCE(NULLIF(ce.cogs_quality,   0), NULLIF(sp.cogs_quality,   0), 0)
        + COALESCE(NULLIF(ce.cogs_other,     0), NULLIF(sp.cogs_other,     0), 0)
      )), 0)::numeric AS total_cogs_returned
      FROM amazon_customer_returns acr
      JOIN amazon_orders ao ON ao.amazon_order_id = acr.amazon_order_id
      LEFT JOIN sku_parameters sp ON sp.sku = acr.sku
      LEFT JOIN LATERAL (
        SELECT olr.refund_date FROM amazon_order_line_refunds olr
        WHERE olr.amazon_order_id = acr.amazon_order_id AND olr.sku = acr.sku
        ORDER BY ABS(EXTRACT(EPOCH FROM (olr.refund_date - acr.return_date::timestamptz))) ASC
        LIMIT 1
      ) rf ON true
      LEFT JOIN LATERAL (
        SELECT
          ce0.cogs_standard  * COALESCE(fx.rate, 1) AS cogs_standard,
          ce0.cogs_freight   * COALESCE(fx.rate, 1) AS cogs_freight,
          ce0.cogs_demurrage * COALESCE(fx.rate, 1) AS cogs_demurrage,
          ce0.cogs_quality   * COALESCE(fx.rate, 1) AS cogs_quality,
          ce0.cogs_other     * COALESCE(fx.rate, 1) AS cogs_other,
          ce0.unit_cogs      * COALESCE(fx.rate, 1) AS unit_cogs
        FROM cogs_entries ce0
        LEFT JOIN LATERAL (
          SELECT rate FROM exchange_rates
          WHERE base_currency = ce0.cogs_currency AND target_currency = 'GBP'
            AND date <= ao.order_date::date
          ORDER BY date DESC LIMIT 1
        ) fx ON ce0.cogs_currency IS DISTINCT FROM 'GBP'
        WHERE ce0.sku = acr.sku AND ce0.effective_from <= ao.order_date::date
          AND (ce0.effective_to IS NULL OR ce0.effective_to >= ao.order_date::date)
        ORDER BY ce0.effective_from DESC LIMIT 1
      ) ce ON true
      WHERE COALESCE(rf.refund_date::date, acr.return_date) BETWEEN $1 AND $2 ${brandFilter} ${parentFilter}
    `, [dateFrom, dateTo]) : { rows: [{ total_cogs_returned: 0 }] };

    const reportingCurrency = await getReportingCurrency();
    const fxRate = await getPeriodRate('GBP', reportingCurrency, dateFrom, dateTo);
    const sym = { GBP: '£', USD: '$', EUR: '€' }[reportingCurrency] || '£';
    const fx = (n) => ((parseFloat(n) || 0) * fxRate);

    const amz = amzResult.rows[0] || {};
    const shp = shpResult.rows[0] || {};
    const totalRefunded = fx(refundResult.rows[0]?.total_refunded || 0);
    const netUnits = parseInt(amz.units_sold || 0) + parseInt(shp.units_sold || 0);

    const grossSales = fx(amz.gross_sales || 0) + fx(shp.gross_sales || 0);
    const discounts  = fx(amz.discounts || 0) + fx(shp.discounts || 0);
    const netRevenue = grossSales - discounts - totalRefunded;

    const feeCommission      = fx(amz.fee_commission || 0);
    const feeFBA             = fx(amz.fee_fba_fulfillment || 0);
    const feeFixedClosing    = fx(amz.fee_fixed_closing || 0);
    const feeVariableClosing = fx(amz.fee_variable_closing || 0);
    const feeDigitalServices = fx(amz.fee_digital_services || 0);
    const feeGiftwrap        = fx(amz.fee_giftwrap || 0);
    const feeShipping        = fx(amz.fee_shipping_chargeback || 0);
    const feeMCF             = fx(shp.mcf_fees || 0);
    const commissionRefunded = fx(refundFeesResult.rows[0]?.fee_commission_refunded || 0);
    const refundAdminFee     = fx(refundFeesResult.rows[0]?.fee_refund_admin || 0);
    const digitalServicesRefunded = fx(refundFeesResult.rows[0]?.fee_digital_services_refunded || 0);
    const totalFees = feeCommission + feeFBA + feeFixedClosing + feeVariableClosing + feeDigitalServices + feeGiftwrap + feeShipping + feeMCF - commissionRefunded + refundAdminFee - digitalServicesRefunded;
    const hasEstimatedFees = amz.has_estimated_fees === true || refundFeesResult.rows[0]?.has_estimated === true;

    const cogsSt  = cogsResult.rows.reduce((s, r) => s + fx(r.cogs_standard  || 0), 0);
    const cogsFr  = cogsResult.rows.reduce((s, r) => s + fx(r.cogs_freight   || 0), 0);
    const cogsDem = cogsResult.rows.reduce((s, r) => s + fx(r.cogs_demurrage || 0), 0);
    const cogsQty = cogsResult.rows.reduce((s, r) => s + fx(r.cogs_quality   || 0), 0);
    const cogsOth = cogsResult.rows.reduce((s, r) => s + fx(r.cogs_other     || 0), 0);
    const cogsReturned = fx(returnsCogsResult.rows[0]?.total_cogs_returned || 0);
    const totalCogs = cogsSt + cogsFr + cogsDem + cogsQty + cogsOth - cogsReturned;

    const grossMargin = netRevenue - totalFees - totalCogs;
    const f = (n) => n.toFixed(2);

    const ppcCost = fx(ppcResult.rows[0]?.ppc_cost || 0);
    const productContribution = grossMargin - ppcCost;

    res.json({
      currency_symbol: sym,
      units: netUnits,
      revenue: {
        gross_sales: f(grossSales), discounts: f(-discounts),
        refunds: f(-totalRefunded), net_revenue: f(netRevenue),
      },
      fees: {
        commission:          f(-feeCommission),
        commission_refunded: f(commissionRefunded),
        fba_fulfillment:     f(-feeFBA),
        fixed_closing:       f(-feeFixedClosing),
        variable_closing:    f(-feeVariableClosing),
        digital_services:    f(-feeDigitalServices + digitalServicesRefunded),
        giftwrap:            f(-feeGiftwrap),
        shipping_chargeback: f(-feeShipping),
        refund_admin_fee:    f(-refundAdminFee),
        mcf_fulfillment:     f(-feeMCF),
        total:               f(-totalFees),
        has_estimated:       hasEstimatedFees,
      },
      cogs: {
        standard:  f(-cogsSt),
        freight:   f(-cogsFr),
        demurrage: f(-cogsDem),
        quality:   f(-cogsQty),
        other:     f(-cogsOth),
        returned:  f(cogsReturned),
        total:     f(-totalCogs),
      },
      gross_margin: f(grossMargin),
      ppc: {
        spend: f(-ppcCost),
      },
      product_contribution: f(productContribution),
      has_cogs: totalCogs > 0 || cogsReturned > 0,
      has_fees: totalFees > 0 || commissionRefunded > 0 || refundAdminFee > 0,
      has_ppc: ppcCost > 0,
    });
  } catch (err) { console.error(err); res.status(500).json({ error: err.message }); }
});

app.get('/api/product-breakdown/countries', async (req, res) => {
  const { sku, from, to, channel = 'all' } = req.query;
  if (!sku) return res.status(400).json({ error: 'sku required' });
  const dateFrom = from || '2020-01-01';
  const dateTo = to || new Date().toISOString().split('T')[0];
  try {
    const reportingCurrency = await getReportingCurrency();
    const fxRate = await getPeriodRate('GBP', reportingCurrency, dateFrom, dateTo);
    const fx = (n) => ((parseFloat(n) || 0) * fxRate);

    let result;
    if (channel === 'shopify') {
      result = await pool.query(`
        SELECT
          COALESCE(so.shipping_country, 'Unknown') AS country,
          'shopify' AS channel,
          SUM(sol.quantity)::int AS units_sold,
          SUM((sol.unit_price * sol.quantity) / vat_divisor(so.shipping_country))::numeric(12,2) AS gross_sales,
          SUM(((sol.unit_price - sol.discount_per_unit) * sol.quantity) / vat_divisor(so.shipping_country))::numeric(12,2) AS net_revenue,
          0::numeric AS total_fees,
          SUM(sol.quantity * COALESCE(ce.unit_cogs, sp.unit_cogs, 0))::numeric(12,2) AS total_cogs
        FROM shopify_order_lines sol
        JOIN shopify_orders so ON so.shopify_order_id = sol.shopify_order_id
        LEFT JOIN sku_parameters sp ON sp.sku = sol.sku
        LEFT JOIN LATERAL (
          SELECT ce0.unit_cogs * COALESCE(fx.rate, 1) AS unit_cogs
          FROM cogs_entries ce0
          LEFT JOIN LATERAL (
            SELECT rate FROM exchange_rates
            WHERE base_currency = ce0.cogs_currency AND target_currency = 'GBP'
              AND date <= sol.order_date::date
            ORDER BY date DESC LIMIT 1
          ) fx ON ce0.cogs_currency IS DISTINCT FROM 'GBP'
          WHERE ce0.sku = sol.sku AND ce0.effective_from <= sol.order_date::date
            AND (ce0.effective_to IS NULL OR ce0.effective_to >= sol.order_date::date)
          ORDER BY ce0.effective_from DESC LIMIT 1
        ) ce ON true
        WHERE sol.sku = $1 AND sol.order_date::date BETWEEN $2 AND $3
        GROUP BY 1 ORDER BY gross_sales DESC
      `, [sku, dateFrom, dateTo]);
    } else if (channel === 'amazon') {
      result = await pool.query(`
        SELECT
          COALESCE(ao.shipping_country, 'Unknown') AS country,
          'amazon' AS channel,
          SUM(aol.quantity)::int AS units_sold,
          SUM(((COALESCE(NULLIF(aol.unit_price,0), lp.last_price, 0) * aol.quantity) + COALESCE(aol.shipping_price,0)) / vat_divisor(ao.shipping_country))::numeric(12,2) AS gross_sales,
          SUM((((COALESCE(NULLIF(aol.unit_price,0), lp.last_price, 0) * aol.quantity) + COALESCE(aol.shipping_price,0)) - COALESCE(aol.promotion_discount,0)) / vat_divisor(ao.shipping_country))::numeric(12,2) AS net_revenue,
          SUM((COALESCE(aol.fee_fba_fulfillment,0) + COALESCE(aol.fee_commission,0) + COALESCE(aol.fee_digital_services,0) + COALESCE(aol.fee_fixed_closing,0)) / vat_divisor_seller())::numeric(12,2) AS total_fees,
          SUM(aol.quantity * COALESCE(ce.unit_cogs, sp.unit_cogs, 0))::numeric(12,2) AS total_cogs
        FROM amazon_order_lines aol
        JOIN amazon_orders ao ON ao.amazon_order_id = aol.amazon_order_id
        LEFT JOIN v_sku_last_price lp ON lp.sku = aol.sku
        LEFT JOIN sku_parameters sp ON sp.sku = aol.sku
        LEFT JOIN LATERAL (
          SELECT ce0.unit_cogs * COALESCE(fx.rate, 1) AS unit_cogs
          FROM cogs_entries ce0
          LEFT JOIN LATERAL (
            SELECT rate FROM exchange_rates
            WHERE base_currency = ce0.cogs_currency AND target_currency = 'GBP'
              AND date <= ao.order_date::date
            ORDER BY date DESC LIMIT 1
          ) fx ON ce0.cogs_currency IS DISTINCT FROM 'GBP'
          WHERE ce0.sku = aol.sku AND ce0.effective_from <= ao.order_date::date
            AND (ce0.effective_to IS NULL OR ce0.effective_to >= ao.order_date::date)
          ORDER BY ce0.effective_from DESC LIMIT 1
        ) ce ON true
        WHERE aol.sku = $1 AND ao.order_date::date BETWEEN $2 AND $3 AND ao.status != 'Canceled'
        GROUP BY 1 ORDER BY gross_sales DESC
      `, [sku, dateFrom, dateTo]);
    } else {
      result = await pool.query(`
        SELECT country, channel,
          SUM(units_sold)::int AS units_sold,
          SUM(gross_sales)::numeric(12,2) AS gross_sales,
          SUM(net_revenue)::numeric(12,2) AS net_revenue,
          SUM(total_fees)::numeric(12,2) AS total_fees,
          SUM(total_cogs)::numeric(12,2) AS total_cogs
        FROM (
          SELECT COALESCE(so.shipping_country, 'Unknown') AS country, 'shopify' AS channel,
            sol.quantity AS units_sold, (sol.unit_price * sol.quantity) / vat_divisor(so.shipping_country) AS gross_sales,
            ((sol.unit_price - sol.discount_per_unit) * sol.quantity) / vat_divisor(so.shipping_country) AS net_revenue,
            0 AS total_fees,
            (sol.quantity * COALESCE(ce.unit_cogs, sp.unit_cogs, 0)) AS total_cogs
          FROM shopify_order_lines sol
          JOIN shopify_orders so ON so.shopify_order_id = sol.shopify_order_id
          LEFT JOIN sku_parameters sp ON sp.sku = sol.sku
          LEFT JOIN LATERAL (
            SELECT ce0.unit_cogs * COALESCE(fx.rate, 1) AS unit_cogs
            FROM cogs_entries ce0
            LEFT JOIN LATERAL (
              SELECT rate FROM exchange_rates
              WHERE base_currency = ce0.cogs_currency AND target_currency = 'GBP'
                AND date <= sol.order_date::date
              ORDER BY date DESC LIMIT 1
            ) fx ON ce0.cogs_currency IS DISTINCT FROM 'GBP'
            WHERE ce0.sku = sol.sku AND ce0.effective_from <= sol.order_date::date
              AND (ce0.effective_to IS NULL OR ce0.effective_to >= sol.order_date::date)
            ORDER BY ce0.effective_from DESC LIMIT 1
          ) ce ON true
          WHERE sol.sku = $1 AND sol.order_date::date BETWEEN $2 AND $3
          UNION ALL
          SELECT COALESCE(ao.shipping_country, 'Unknown') AS country, 'amazon' AS channel,
            aol.quantity AS units_sold,
            ((COALESCE(NULLIF(aol.unit_price,0), lp.last_price, 0) * aol.quantity) + COALESCE(aol.shipping_price,0)) / vat_divisor(ao.shipping_country) AS gross_sales,
            (((COALESCE(NULLIF(aol.unit_price,0), lp.last_price, 0) * aol.quantity) + COALESCE(aol.shipping_price,0)) - COALESCE(aol.promotion_discount,0)) / vat_divisor(ao.shipping_country) AS net_revenue,
            (COALESCE(aol.fee_fba_fulfillment,0) + COALESCE(aol.fee_commission,0) + COALESCE(aol.fee_digital_services,0) + COALESCE(aol.fee_fixed_closing,0)) / vat_divisor_seller() AS total_fees,
            (aol.quantity * COALESCE(ce.unit_cogs, sp.unit_cogs, 0)) AS total_cogs
          FROM amazon_order_lines aol
          JOIN amazon_orders ao ON ao.amazon_order_id = aol.amazon_order_id
          LEFT JOIN v_sku_last_price lp ON lp.sku = aol.sku
          LEFT JOIN sku_parameters sp ON sp.sku = aol.sku
          LEFT JOIN LATERAL (
            SELECT ce0.unit_cogs * COALESCE(fx.rate, 1) AS unit_cogs
            FROM cogs_entries ce0
            LEFT JOIN LATERAL (
              SELECT rate FROM exchange_rates
              WHERE base_currency = ce0.cogs_currency AND target_currency = 'GBP'
                AND date <= ao.order_date::date
              ORDER BY date DESC LIMIT 1
            ) fx ON ce0.cogs_currency IS DISTINCT FROM 'GBP'
            WHERE ce0.sku = aol.sku AND ce0.effective_from <= ao.order_date::date
              AND (ce0.effective_to IS NULL OR ce0.effective_to >= ao.order_date::date)
            ORDER BY ce0.effective_from DESC LIMIT 1
          ) ce ON true
          WHERE aol.sku = $1 AND ao.order_date::date BETWEEN $2 AND $3 AND ao.status != 'Canceled'
        ) combined
        GROUP BY country, channel ORDER BY gross_sales DESC
      `, [sku, dateFrom, dateTo]);
    }

    const rows = result.rows.map(r => {
      const netRev  = fx(r.net_revenue);
      const fees    = fx(r.total_fees);
      const cogs    = fx(r.total_cogs);
      const profit  = netRev - fees - cogs;
      const marginPct = netRev > 0 ? (profit / netRev * 100) : 0;
      return {
        country:      r.country,
        channel:      r.channel,
        units_sold:   r.units_sold,
        gross_sales:  fx(r.gross_sales).toFixed(2),
        net_revenue:  netRev.toFixed(2),
        total_fees:   fees.toFixed(2),
        total_cogs:   cogs.toFixed(2),
        gross_profit: profit.toFixed(2),
        gross_margin_pct: marginPct.toFixed(1),
        profit_pct:   marginPct.toFixed(1), // same until PPC wired
        has_cogs:     cogs > 0,
      };
    });
    res.json(rows);
  } catch (err) { console.error(err); res.status(500).json({ error: err.message }); }
});

// Product Breakdown — individual orders and refunds for a single SKU, for the "Orders" panel.
// Amazon lines carry their own item_tax as reported by SP-API, so that's used directly rather
// than the vat_divisor() estimate the rest of the dashboard relies on; Amazon refunds and all
// Shopify figures have no per-line tax stored, so those fall back to vat_divisor() same as
// everywhere else. Total is the tax-inclusive amount actually charged/refunded; Net = Total - Tax.
app.get('/api/product-breakdown/orders', async (req, res) => {
  const { sku, from, to, channel = 'all', limit } = req.query;
  if (!sku) return res.status(400).json({ error: 'sku required' });
  const dateFrom = from || '2020-01-01';
  const dateTo = to || new Date().toISOString().split('T')[0];
  const rowLimit = Math.min(parseInt(limit, 10) || 200, 500);
  try {
    const reportingCurrency = await getReportingCurrency();
    const fxRate = await getPeriodRate('GBP', reportingCurrency, dateFrom, dateTo);
    const fx = (n) => ((parseFloat(n) || 0) * fxRate);

    const includeAmazon = channel !== 'shopify';
    const includeShopify = channel !== 'amazon';

    const ordersParts = [];
    const refundsParts = [];
    if (includeAmazon) {
      ordersParts.push(`
        SELECT 'amazon' AS channel, ao.order_date, ao.shipping_country AS marketplace,
          ao.amazon_order_id AS order_id, ao.status, ao.fulfillment_channel,
          aol.quantity,
          (COALESCE(NULLIF(aol.unit_price,0), lp.last_price, 0) * aol.quantity + COALESCE(aol.shipping_price,0) - COALESCE(aol.promotion_discount,0))::numeric AS total,
          (COALESCE(aol.item_tax,0) + COALESCE(aol.shipping_tax,0))::numeric AS tax
        FROM amazon_order_lines aol
        JOIN amazon_orders ao ON ao.amazon_order_id = aol.amazon_order_id
        LEFT JOIN v_sku_last_price lp ON lp.sku = aol.sku
        WHERE aol.sku = $1 AND ao.order_date::date BETWEEN $2 AND $3 AND ao.status != 'Canceled'
      `);
      refundsParts.push(`
        SELECT 'amazon' AS channel, olr.refund_date AS order_date, ao.shipping_country AS marketplace,
          olr.amazon_order_id AS order_id, 'Refunded'::text AS status, ao.fulfillment_channel,
          olr.quantity_refunded AS quantity,
          olr.amount_refunded::numeric AS total,
          (olr.amount_refunded * (1 - 1/vat_divisor(ao.shipping_country)))::numeric AS tax
        FROM amazon_order_line_refunds olr
        LEFT JOIN amazon_orders ao ON ao.amazon_order_id = olr.amazon_order_id
        WHERE olr.sku = $1 AND olr.refund_date::date BETWEEN $2 AND $3
      `);
    }
    if (includeShopify) {
      ordersParts.push(`
        SELECT 'shopify' AS channel, sol.order_date, so.shipping_country AS marketplace,
          so.shopify_order_number::text AS order_id, so.financial_status AS status, so.fulfillment_status AS fulfillment_channel,
          sol.quantity,
          ((sol.unit_price - sol.discount_per_unit) * sol.quantity)::numeric AS total,
          (((sol.unit_price - sol.discount_per_unit) * sol.quantity) * (1 - 1/vat_divisor(so.shipping_country)))::numeric AS tax
        FROM shopify_order_lines sol
        JOIN shopify_orders so ON so.shopify_order_id = sol.shopify_order_id
        WHERE sol.sku = $1 AND sol.order_date::date BETWEEN $2 AND $3 AND so.financial_status != 'voided'
      `);
      refundsParts.push(`
        SELECT 'shopify' AS channel, st.transaction_date AS order_date, so.shipping_country AS marketplace,
          so.shopify_order_number::text AS order_id, 'Refunded'::text AS status, so.fulfillment_status AS fulfillment_channel,
          NULL::int AS quantity,
          (st.amount * (sol.line_gross / NULLIF(ot.order_gross,0)))::numeric AS total,
          ((st.amount * (sol.line_gross / NULLIF(ot.order_gross,0))) * (1 - 1/vat_divisor(so.shipping_country)))::numeric AS tax
        FROM shopify_transactions st
        JOIN shopify_order_lines sol ON sol.shopify_order_id = st.shopify_order_id AND sol.sku = $1
        LEFT JOIN shopify_orders so ON so.shopify_order_id = st.shopify_order_id
        JOIN (SELECT shopify_order_id, SUM(line_gross) AS order_gross FROM shopify_order_lines GROUP BY shopify_order_id) ot
          ON ot.shopify_order_id = st.shopify_order_id
        WHERE st.kind = 'refund' AND st.status = 'success' AND st.transaction_date::date BETWEEN $2 AND $3
      `);
    }

    const [ordersResult, refundsResult] = await Promise.all([
      pool.query(`${ordersParts.join(' UNION ALL ')} ORDER BY order_date DESC LIMIT $4`, [sku, dateFrom, dateTo, rowLimit]),
      pool.query(`${refundsParts.join(' UNION ALL ')} ORDER BY order_date DESC LIMIT $4`, [sku, dateFrom, dateTo, rowLimit]),
    ]);

    const mapRow = (r) => {
      const total = fx(r.total);
      const tax = fx(r.tax);
      return {
        channel: r.channel,
        order_date: r.order_date,
        marketplace: r.marketplace,
        order_id: r.order_id,
        status: r.status,
        fulfillment: r.fulfillment_channel === 'AFN' ? 'FBA' : r.fulfillment_channel === 'MFN' ? 'FBM' : (r.fulfillment_channel || null),
        quantity: r.quantity,
        net: (total - tax).toFixed(2),
        tax: tax.toFixed(2),
        total: total.toFixed(2),
      };
    };

    res.json({
      currency_symbol: currencySymbol(reportingCurrency),
      orders: ordersResult.rows.map(mapRow),
      refunds: refundsResult.rows.map(mapRow),
    });
  } catch (err) { console.error(err); res.status(500).json({ error: err.message }); }
});

// Settings — COGS: get all SKUs with current COGS and entry count
app.get('/api/settings/cogs', async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT
        all_skus.sku,
        COALESCE(sp.product_name, aol.title, sol.product_title) AS product_name,
        sp.asin,
        sp.image_url,
        sp.brand,
        sp.parent_asin,
        COALESCE(sp.unit_cogs, 0) AS unit_cogs,
        ce.cogs_standard,
        ce.cogs_freight,
        ce.cogs_demurrage,
        ce.cogs_quality,
        ce.cogs_other,
        COALESCE(ce.cogs_currency, 'GBP') AS cogs_currency,
        ce.effective_from,
        ce.effective_to,
        ce.notes,
        COALESCE(entry_count.cnt, 0)::int AS entry_count
      FROM (
        SELECT DISTINCT sku FROM (
          SELECT sku FROM amazon_order_lines WHERE sku IS NOT NULL
          UNION
          SELECT sku FROM shopify_order_lines WHERE sku IS NOT NULL
        ) s
      ) all_skus
      LEFT JOIN sku_parameters sp ON sp.sku = all_skus.sku
      LEFT JOIN LATERAL (
        SELECT title FROM amazon_order_lines WHERE sku = all_skus.sku LIMIT 1
      ) aol ON true
      LEFT JOIN LATERAL (
        SELECT product_title FROM shopify_order_lines WHERE sku = all_skus.sku LIMIT 1
      ) sol ON true
      LEFT JOIN LATERAL (
        SELECT * FROM cogs_entries
        WHERE sku = all_skus.sku AND effective_to IS NULL
        ORDER BY effective_from DESC LIMIT 1
      ) ce ON true
      LEFT JOIN (
        SELECT sku, COUNT(*) AS cnt FROM cogs_entries GROUP BY sku
      ) entry_count ON entry_count.sku = all_skus.sku
      ORDER BY COALESCE(sp.product_name, aol.title, sol.product_title)
    `);
    res.json(result.rows);
  } catch (err) { console.error(err); res.status(500).json({ error: err.message }); }
});

// CSV helpers for the COGS bulk export/import round-trip below.
function csvEscape(v) {
  const s = v === null || v === undefined ? '' : String(v);
  return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}
function parseCsv(text) {
  const rows = [];
  let row = [], field = '', inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQuotes) {
      if (c === '"') { if (text[i + 1] === '"') { field += '"'; i++; } else inQuotes = false; }
      else field += c;
    } else if (c === '"') inQuotes = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n') { row.push(field); rows.push(row); row = []; field = ''; }
    else if (c === '\r') { /* skip, \n handles the line break */ }
    else field += c;
  }
  if (field.length || row.length) { row.push(field); rows.push(row); }
  return rows.filter(r => r.some(v => v.trim() !== ''));
}

// Settings — COGS: export all SKUs (with full entry history, one row per entry; SKUs with
// no entries yet get a single blank template row) as CSV, for bulk editing in Excel.
// NOTE: registered before the /:sku-parameterized routes below — otherwise Express would
// match "export"/"import" as a :sku value on those routes and this would be unreachable.
app.get('/api/settings/cogs/export', async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT
        all_skus.sku,
        COALESCE(sp.product_name, aol.title, sol.product_title) AS product_name,
        ce.id, ce.effective_from, ce.effective_to,
        ce.cogs_standard, ce.cogs_freight, ce.cogs_demurrage, ce.cogs_quality, ce.cogs_other,
        COALESCE(ce.cogs_currency, 'GBP') AS cogs_currency,
        ce.notes
      FROM (
        SELECT DISTINCT sku FROM (
          SELECT sku FROM amazon_order_lines WHERE sku IS NOT NULL
          UNION
          SELECT sku FROM shopify_order_lines WHERE sku IS NOT NULL
        ) s
      ) all_skus
      LEFT JOIN sku_parameters sp ON sp.sku = all_skus.sku
      LEFT JOIN LATERAL (SELECT title FROM amazon_order_lines WHERE sku = all_skus.sku LIMIT 1) aol ON true
      LEFT JOIN LATERAL (SELECT product_title FROM shopify_order_lines WHERE sku = all_skus.sku LIMIT 1) sol ON true
      LEFT JOIN cogs_entries ce ON ce.sku = all_skus.sku
      ORDER BY COALESCE(sp.product_name, aol.title, sol.product_title), all_skus.sku, ce.effective_from DESC NULLS LAST
    `);

    const header = ['id', 'sku', 'product_name', 'effective_from', 'effective_to', 'cogs_standard', 'cogs_freight', 'cogs_demurrage', 'cogs_quality', 'cogs_other', 'cogs_currency', 'notes'];
    const toDate = (d) => d ? new Date(d).toISOString().split('T')[0] : '';
    const lines = [header.join(',')];
    for (const r of result.rows) {
      lines.push([
        r.id ?? '', csvEscape(r.sku), csvEscape(r.product_name || ''),
        toDate(r.effective_from), toDate(r.effective_to),
        r.cogs_standard ?? '', r.cogs_freight ?? '', r.cogs_demurrage ?? '', r.cogs_quality ?? '', r.cogs_other ?? '',
        r.cogs_currency || 'GBP', csvEscape(r.notes || ''),
      ].join(','));
    }
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="cogs_export_${new Date().toISOString().split('T')[0]}.csv"`);
    res.send(lines.join('\r\n'));
  } catch (err) { console.error(err); res.status(500).json({ error: err.message }); }
});

// Settings — COGS: bulk import from the CSV produced by /export. Rows with an `id` update
// that entry in place; rows without one insert a new entry (auto-closing the previous open
// entry for that SKU, same as the single-entry POST). Blank template rows (no effective_from
// and no id) are skipped. Each row succeeds/fails independently so one bad row in a large
// sheet doesn't roll back the rest of the import.
app.post('/api/settings/cogs/import', async (req, res) => {
  const text = typeof req.body === 'string' ? req.body : '';
  if (!text.trim()) return res.status(400).json({ error: 'Empty CSV body' });
  const rows = parseCsv(text);
  if (!rows.length) return res.status(400).json({ error: 'No rows found' });
  const header = rows[0].map(h => h.trim().toLowerCase());
  if (!header.includes('sku')) return res.status(400).json({ error: 'Missing required column: sku' });
  const col = (cols, name) => { const i = header.indexOf(name); return i === -1 ? '' : (cols[i] || '').trim(); };
  const toNum = (v) => { const n = parseFloat(v); return isNaN(n) ? 0 : n; };

  const results = { inserted: 0, updated: 0, skipped: 0, errors: [] };
  for (let i = 1; i < rows.length; i++) {
    const cols = rows[i];
    const sku = col(cols, 'sku');
    const idVal = col(cols, 'id');
    const effective_from = col(cols, 'effective_from') || null;
    const effective_to = col(cols, 'effective_to') || null;
    if (!sku || (!idVal && !effective_from)) { results.skipped++; continue; }

    const cogs_standard = toNum(col(cols, 'cogs_standard'));
    const cogs_freight = toNum(col(cols, 'cogs_freight'));
    const cogs_demurrage = toNum(col(cols, 'cogs_demurrage'));
    const cogs_quality = toNum(col(cols, 'cogs_quality'));
    const cogs_other = toNum(col(cols, 'cogs_other'));
    const cogs_currency = col(cols, 'cogs_currency') || 'GBP';
    const notes = col(cols, 'notes') || null;
    const unit_cogs = cogs_standard + cogs_freight + cogs_demurrage + cogs_quality + cogs_other;

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      if (idVal) {
        const r = await client.query(`
          UPDATE cogs_entries SET
            effective_from = COALESCE($1::date, effective_from), effective_to = $2::date,
            cogs_standard = $3, cogs_freight = $4, cogs_demurrage = $5,
            cogs_quality = $6, cogs_other = $7, cogs_currency = $8,
            unit_cogs = $9, notes = $10, updated_at = NOW()
          WHERE id = $11 RETURNING sku, effective_to IS NULL AS is_current
        `, [effective_from, effective_to, cogs_standard, cogs_freight, cogs_demurrage, cogs_quality, cogs_other, cogs_currency, unit_cogs, notes, idVal]);
        if (!r.rows.length) { await client.query('ROLLBACK'); results.errors.push({ row: i + 1, sku, error: `Entry id ${idVal} not found` }); continue; }
        if (r.rows[0].is_current) {
          await client.query(`UPDATE sku_parameters SET unit_cogs = $1, updated_at = NOW() WHERE sku = $2`, [unit_cogs, r.rows[0].sku]);
        }
        await client.query('COMMIT');
        results.updated++;
      } else {
        await client.query(`
          UPDATE cogs_entries SET effective_to = $1::date - INTERVAL '1 day', updated_at = NOW()
          WHERE sku = $2 AND effective_to IS NULL AND effective_from < $1::date
        `, [effective_from, sku]);
        await client.query(`
          INSERT INTO cogs_entries (sku, effective_from, effective_to, cogs_standard, cogs_freight, cogs_demurrage, cogs_quality, cogs_other, cogs_currency, unit_cogs, notes)
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
        `, [sku, effective_from, effective_to, cogs_standard, cogs_freight, cogs_demurrage, cogs_quality, cogs_other, cogs_currency, unit_cogs, notes]);
        if (!effective_to) {
          await client.query(`
            INSERT INTO sku_parameters (sku, unit_cogs, is_active, updated_at)
            VALUES ($1, $2, true, NOW())
            ON CONFLICT (sku) DO UPDATE SET unit_cogs = $2, updated_at = NOW()
          `, [sku, unit_cogs]);
        }
        await client.query('COMMIT');
        results.inserted++;
      }
    } catch (e) {
      await client.query('ROLLBACK');
      results.errors.push({ row: i + 1, sku, error: e.message });
    } finally { client.release(); }
  }
  res.json({ ok: true, ...results });
});

// Settings — COGS: get history for a single SKU
app.get('/api/settings/cogs/:sku/history', async (req, res) => {
  const { sku } = req.params;
  try {
    const result = await pool.query(`
      SELECT id, sku, effective_from, effective_to,
        cogs_standard, cogs_freight, cogs_demurrage, cogs_quality, cogs_other,
        cogs_currency, unit_cogs, notes, created_at, updated_at
      FROM cogs_entries WHERE sku = $1
      ORDER BY effective_from DESC
    `, [sku]);
    res.json(result.rows);
  } catch (err) { console.error(err); res.status(500).json({ error: err.message }); }
});

// Settings — COGS: add new entry (auto-closes previous open entry)
app.post('/api/settings/cogs/:sku', async (req, res) => {
  const { sku } = req.params;
  const { effective_from, cogs_standard, cogs_freight, cogs_demurrage, cogs_quality, cogs_other, cogs_currency = 'GBP', notes = null } = req.body;
  if (!effective_from) return res.status(400).json({ error: 'effective_from is required' });
  const toNum = (v) => parseFloat(v || 0) || 0;
  const unit_cogs = [cogs_standard, cogs_freight, cogs_demurrage, cogs_quality, cogs_other].reduce((s, v) => s + toNum(v), 0);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // Close previous open entry (set effective_to = effective_from - 1 day)
    await client.query(`
      UPDATE cogs_entries SET effective_to = $1::date - INTERVAL '1 day', updated_at = NOW()
      WHERE sku = $2 AND effective_to IS NULL AND effective_from < $1::date
    `, [effective_from, sku]);
    // Insert new entry
    const result = await client.query(`
      INSERT INTO cogs_entries (sku, effective_from, cogs_standard, cogs_freight, cogs_demurrage, cogs_quality, cogs_other, cogs_currency, unit_cogs, notes)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
      RETURNING *
    `, [sku, effective_from, toNum(cogs_standard), toNum(cogs_freight), toNum(cogs_demurrage), toNum(cogs_quality), toNum(cogs_other), cogs_currency, unit_cogs, notes]);
    // Update sku_parameters.unit_cogs with latest value
    await client.query(`
      INSERT INTO sku_parameters (sku, unit_cogs, is_active, updated_at)
      VALUES ($1, $2, true, NOW())
      ON CONFLICT (sku) DO UPDATE SET unit_cogs = $2, updated_at = NOW()
    `, [sku, unit_cogs]);
    await client.query('COMMIT');
    res.json({ ok: true, entry: result.rows[0] });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error(err);
    res.status(500).json({ error: err.message });
  } finally { client.release(); }
});

// Settings — COGS: update an existing entry (inline edit)
app.put('/api/settings/cogs/entry/:id', async (req, res) => {
  const { id } = req.params;
  const { effective_from, effective_to, cogs_standard, cogs_freight, cogs_demurrage, cogs_quality, cogs_other, cogs_currency = 'GBP', notes = null } = req.body;
  // Coerce empty strings to 0 to avoid numeric cast errors
  const toNum = (v) => parseFloat(v || 0) || 0;
  const std = toNum(cogs_standard), frt = toNum(cogs_freight), dem = toNum(cogs_demurrage), qty = toNum(cogs_quality), oth = toNum(cogs_other);
  const unit_cogs = std + frt + dem + qty + oth;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await client.query(`
      UPDATE cogs_entries SET
        effective_from = $1, effective_to = $2,
        cogs_standard = $3, cogs_freight = $4, cogs_demurrage = $5,
        cogs_quality = $6, cogs_other = $7, cogs_currency = $8,
        unit_cogs = $9, notes = $10, updated_at = NOW()
      WHERE id = $11 RETURNING *, effective_to IS NULL AS is_current
    `, [effective_from, effective_to || null, std, frt, dem, qty, oth, cogs_currency, unit_cogs, notes, id]);
    if (!result.rows.length) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Entry not found' }); }
    const entry = result.rows[0];
    // If this is the current (open) entry, update sku_parameters.unit_cogs too
    if (!entry.effective_to) {
      await client.query(`
        UPDATE sku_parameters SET unit_cogs = $1, updated_at = NOW() WHERE sku = $2
      `, [unit_cogs, entry.sku]);
    }
    await client.query('COMMIT');
    res.json({ ok: true, entry });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error(err); res.status(500).json({ error: err.message });
  } finally { client.release(); }
});

// FX Rates — sync all pairs between GBP, USD, EUR from Frankfurter API (ECB data).
// Extracted from the route handler so it can also be called on a schedule (see bottom of
// this file) — Settings.js has always told users this syncs "automatically", but until now
// nothing actually called this endpoint on its own, so exchange_rates could sit empty/stale
// and every getPeriodRate() lookup silently fell back to a rate of 1 (no visible conversion).
async function syncFxRates(daysBack = 3) {
  // Fetch GBP→USD and GBP→EUR from Frankfurter, then derive all 6 pairs
  const basePairs = [['GBP', 'USD'], ['GBP', 'EUR']];
  const endDate = new Date().toISOString().split('T')[0];
  const startDate = new Date(Date.now() - daysBack * 86400000).toISOString().split('T')[0];

  // Collect raw rates keyed by date
  const rawRates = {}; // { '2024-01-15': { 'GBP_USD': 1.27, 'GBP_EUR': 1.17 } }
  for (const [base, target] of basePairs) {
    const url = `https://api.frankfurter.app/${startDate}..${endDate}?from=${base}&to=${target}`;
    const resp = await fetch(url);
    const data = await resp.json();
    if (!data.rates) continue;
    for (const [date, rates] of Object.entries(data.rates)) {
      if (!rawRates[date]) rawRates[date] = {};
      rawRates[date][`${base}_${target}`] = parseFloat(rates[target]);
    }
  }

  let synced = 0;
  for (const [date, rates] of Object.entries(rawRates)) {
    const gbpUsd = rates['GBP_USD'];
    const gbpEur = rates['GBP_EUR'];
    if (!gbpUsd || !gbpEur) continue;

    // Derive all 6 pairs
    const pairs = [
      ['GBP', 'USD', gbpUsd],
      ['GBP', 'EUR', gbpEur],
      ['USD', 'GBP', 1 / gbpUsd],
      ['EUR', 'GBP', 1 / gbpEur],
      ['USD', 'EUR', gbpEur / gbpUsd],
      ['EUR', 'USD', gbpUsd / gbpEur],
    ];

    for (const [base, target, rate] of pairs) {
      await pool.query(`
        INSERT INTO exchange_rates (date, base_currency, target_currency, rate, source, created_at)
        VALUES ($1, $2, $3, $4, 'frankfurter', NOW())
        ON CONFLICT (date, base_currency, target_currency) DO UPDATE SET rate = EXCLUDED.rate
      `, [date, base, target, rate]);
      synced++;
    }
  }
  return { synced, days: Object.keys(rawRates).length };
}

app.post('/api/sync-fx', async (req, res) => {
  const { daysBack = 3 } = req.body || {};
  try {
    const result = await syncFxRates(daysBack);
    res.json({ ok: true, ...result });
  } catch (err) { console.error(err); res.status(500).json({ error: err.message }); }
});

// Client config — get reporting currency + timezone + company details (for report headers/exports)
app.get('/api/settings/config', async (req, res) => {
  try {
    const result = await pool.query('SELECT reporting_currency, timezone, client_name, company_address, company_id, vat_number, company_country FROM client_config LIMIT 1');
    const row = result.rows[0] || { reporting_currency: 'GBP', timezone: 'UTC' };
    // vat_registered is derived, not stored - presence of a VAT number IS the registration
    // signal (see vat_divisor() in the migration above). Exposed here read-only so Settings can
    // show status without a separate toggle that could drift out of sync with the VAT number.
    row.vat_registered = !!(row.vat_number && row.vat_number.trim());
    res.json(row);
  } catch (err) { console.error(err); res.status(500).json({ error: err.message }); }
});

// Client config — update reporting currency, timezone, and/or company details. Each field is
// optional - only the ones present in the request body are changed (COALESCE keeps the rest
// as-is), so the currency selector, timezone selector, and company info form on the Settings
// page can save independently.
app.put('/api/settings/config', async (req, res) => {
  const { reporting_currency, timezone, client_name, company_address, company_id, vat_number, company_country } = req.body;
  if (reporting_currency !== undefined && !['GBP', 'USD', 'EUR'].includes(reporting_currency)) {
    return res.status(400).json({ error: 'Invalid currency' });
  }
  // Matches the IANA_TZ_PATTERN used for the pooled-connection SET TIME ZONE near the top of
  // this file - keep these in sync.
  if (timezone !== undefined && !/^[A-Za-z0-9_+\-]+(\/[A-Za-z0-9_+\-]+)*$/.test(timezone)) {
    return res.status(400).json({ error: 'Invalid timezone' });
  }
  if (company_country !== undefined && company_country !== null && company_country !== '' && !/^[A-Z]{2}$/.test(company_country)) {
    return res.status(400).json({ error: 'company_country must be a 2-letter ISO code' });
  }
  try {
    const result = await pool.query(`
      UPDATE client_config SET
        reporting_currency = COALESCE($1, reporting_currency),
        timezone = COALESCE($2, timezone),
        client_name = COALESCE($3, client_name),
        company_address = COALESCE($4, company_address),
        company_id = COALESCE($5, company_id),
        vat_number = COALESCE($6, vat_number),
        company_country = COALESCE(NULLIF($7, ''), company_country),
        updated_at = NOW()
      RETURNING reporting_currency, timezone, client_name, company_address, company_id, vat_number, company_country
    `, [reporting_currency ?? null, timezone ?? null, client_name ?? null, company_address ?? null, company_id ?? null, vat_number ?? null, company_country ?? null]);
    const row = result.rows[0] || {};
    row.vat_registered = !!(row.vat_number && row.vat_number.trim());
    res.json({ ok: true, ...row });
  } catch (err) { console.error(err); res.status(500).json({ error: err.message }); }
});

// VAT rates — list/add/update/remove per-country standard rates. Used by vat_divisor()/
// vat_divisor_seller() (see migration above) to strip VAT from sales/fees for VAT-registered
// accounts; editable here since rates do change and new countries come up as a business expands.
app.get('/api/settings/vat-rates', async (req, res) => {
  try {
    const result = await pool.query('SELECT country_code, country_name, standard_rate FROM vat_rates ORDER BY country_name');
    res.json(result.rows);
  } catch (err) { console.error(err); res.status(500).json({ error: err.message }); }
});

app.put('/api/settings/vat-rates/:code', async (req, res) => {
  const code = String(req.params.code || '').toUpperCase();
  const { country_name, standard_rate } = req.body;
  if (!/^[A-Z]{2}$/.test(code)) return res.status(400).json({ error: 'country_code must be a 2-letter ISO code' });
  const rate = parseFloat(standard_rate);
  if (!country_name || isNaN(rate) || rate < 0 || rate > 100) {
    return res.status(400).json({ error: 'country_name and a standard_rate between 0 and 100 are required' });
  }
  try {
    await pool.query(`
      INSERT INTO vat_rates (country_code, country_name, standard_rate, updated_at)
      VALUES ($1, $2, $3, NOW())
      ON CONFLICT (country_code) DO UPDATE SET country_name = EXCLUDED.country_name, standard_rate = EXCLUDED.standard_rate, updated_at = NOW()
    `, [code, country_name, rate]);
    res.json({ ok: true, country_code: code, country_name, standard_rate: rate });
  } catch (err) { console.error(err); res.status(500).json({ error: err.message }); }
});

app.delete('/api/settings/vat-rates/:code', async (req, res) => {
  const code = String(req.params.code || '').toUpperCase();
  try {
    await pool.query('DELETE FROM vat_rates WHERE country_code = $1', [code]);
    res.json({ ok: true });
  } catch (err) { console.error(err); res.status(500).json({ error: err.message }); }
});

// Brands and parent ASINs — for filter dropdowns
app.get('/api/brands', async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT DISTINCT brand FROM sku_parameters WHERE brand IS NOT NULL ORDER BY brand
    `);
    const parentResult = await pool.query(`
      SELECT DISTINCT parent_asin FROM sku_parameters WHERE parent_asin IS NOT NULL ORDER BY parent_asin
    `);
    res.json({
      brands: result.rows.map(r => r.brand),
      parent_asins: parentResult.rows.map(r => r.parent_asin),
    });
  } catch (err) { console.error(err); res.status(500).json({ error: err.message }); }
});

// Cash flow assumptions — the manual inputs GET /api/cashflow blends with the sales
// forecast and synced payout history. Single row, created on first read if missing (the
// table has no natural business key to seed a row with at migration time).
//
// known_outflows shape: a JSON array of
//   { id, label, amount, type: 'one_time' | 'monthly', date, day_of_month, start_date, end_date }
// - 'one_time': amount lands once, on `date`.
// - 'monthly': amount recurs on `day_of_month` (1-28, so it exists in every month) from
//   `start_date` through `end_date` (end_date null = indefinitely) - covers salaries, rent,
//   and other recurring commitments GET /api/cashflow expands into occurrences within
//   whatever horizon it's asked for.
app.get('/api/cashflow-assumptions', async (req, res) => {
  try {
    let result = await pool.query('SELECT * FROM cashflow_assumptions ORDER BY id LIMIT 1');
    if (result.rows.length === 0) {
      result = await pool.query('INSERT INTO cashflow_assumptions DEFAULT VALUES RETURNING *');
    }
    res.json(result.rows[0]);
  } catch (err) { console.error(err); res.status(500).json({ error: err.message }); }
});

app.put('/api/cashflow-assumptions', async (req, res) => {
  const {
    known_outflows,
    minimum_cash_threshold, opening_bank_balance, balance_as_of_date,
  } = req.body;
  const numeric = (v) => (v === undefined ? undefined : parseFloat(v));
  if (known_outflows !== undefined && known_outflows !== null && !Array.isArray(known_outflows)) {
    return res.status(400).json({ error: 'known_outflows must be an array' });
  }
  try {
    let existing = await pool.query('SELECT id FROM cashflow_assumptions ORDER BY id LIMIT 1');
    if (existing.rows.length === 0) {
      existing = await pool.query('INSERT INTO cashflow_assumptions DEFAULT VALUES RETURNING id');
    }
    const result = await pool.query(`
      UPDATE cashflow_assumptions SET
        known_outflows = COALESCE($1::jsonb, known_outflows),
        minimum_cash_threshold = COALESCE($2, minimum_cash_threshold),
        opening_bank_balance = COALESCE($3, opening_bank_balance),
        balance_as_of_date = COALESCE($4, balance_as_of_date),
        updated_at = NOW()
      WHERE id = $5
      RETURNING *
    `, [
      known_outflows !== undefined ? JSON.stringify(known_outflows) : null,
      numeric(minimum_cash_threshold) ?? null, numeric(opening_bank_balance) ?? null, balance_as_of_date ?? null,
      existing.rows[0].id,
    ]);
    res.json(result.rows[0]);
  } catch (err) { console.error(err); res.status(500).json({ error: err.message }); }
});

// Procurement assumptions — one row per product family, keyed by parent ASIN for a SKU
// that's part of a variant family, or by the SKU's own ASIN for a standalone listing with
// no parent_asin (a family of one) - so a loose ASIN still gets a row instead of silently
// having no way to configure procurement at all. Lists every family with any SKU (so the
// Settings page has something to configure even before a row exists - unconfigured ones
// come back with the table's own defaults, not a missing entry), along with enough product
// context (name/image, variant count, current combined sellable stock) for the Settings
// list to be readable without a second round trip.
app.get('/api/procurement-assumptions', async (req, res) => {
  try {
    const result = await pool.query(`
      WITH latest_stock AS (
        SELECT DISTINCT ON (sku) sku, fulfillable_quantity FROM amazon_inventory_snapshots ORDER BY sku, snapshot_date DESC
      ),
      -- sku_parameters.product_name is often unpopulated - fall back to the real Amazon
      -- listing title captured per order line, same convention used elsewhere (Inventory,
      -- Sales Forecast).
      order_title AS (
        SELECT DISTINCT ON (sku) sku, title FROM amazon_order_lines WHERE title IS NOT NULL ORDER BY sku, synced_at DESC
      ),
      parents AS (
        -- A SKU with no parent_asin is a standalone listing (not part of a variant family) -
        -- its own ASIN is its family of one, so it still gets a row here instead of being
        -- silently dropped from Procurement entirely.
        SELECT COALESCE(sp.parent_asin, sp.asin) AS parent_asin,
          COUNT(*)::int AS sku_count,
          (ARRAY_AGG(COALESCE(sp.product_name, ot.title) ORDER BY sp.sku) FILTER (WHERE COALESCE(sp.product_name, ot.title) IS NOT NULL))[1] AS product_name,
          (ARRAY_AGG(sp.image_url ORDER BY sp.sku) FILTER (WHERE sp.image_url IS NOT NULL))[1] AS image_url,
          COALESCE(SUM(ls.fulfillable_quantity), 0)::int AS sellable_units
        FROM sku_parameters sp
        LEFT JOIN latest_stock ls ON ls.sku = sp.sku
        LEFT JOIN order_title ot ON ot.sku = sp.sku
        WHERE COALESCE(sp.parent_asin, sp.asin) IS NOT NULL
        GROUP BY COALESCE(sp.parent_asin, sp.asin)
      )
      SELECT p.parent_asin, p.sku_count, p.product_name, p.image_url, p.sellable_units,
        COALESCE(pa.procurement_lead_days, 90) AS procurement_lead_days,
        COALESCE(pa.payment_days_after_order, 0) AS payment_days_after_order,
        COALESCE(pa.moq, 1) AS moq,
        (pa.parent_asin IS NOT NULL) AS configured
      FROM parents p
      LEFT JOIN procurement_assumptions pa ON pa.parent_asin = p.parent_asin
      ORDER BY p.sellable_units DESC, p.parent_asin
    `);
    res.json(result.rows);
  } catch (err) { console.error(err); res.status(500).json({ error: err.message }); }
});

app.put('/api/procurement-assumptions/:parent_asin', async (req, res) => {
  const { parent_asin } = req.params;
  const leadDays = parseInt(req.body.procurement_lead_days, 10);
  const payAfter = parseInt(req.body.payment_days_after_order, 10);
  // moq is optional on this PUT (the chatbot's update_procurement_assumptions tool, for
  // instance, may only ever touch lead time/payment timing) - omitted means "leave it as
  // whatever it already is", not "reset to 1", via the COALESCE in the query below.
  const moqProvided = req.body.moq !== undefined && req.body.moq !== null;
  const moq = moqProvided ? parseInt(req.body.moq, 10) : null;
  if (isNaN(leadDays) || leadDays <= 0) {
    return res.status(400).json({ error: 'procurement_lead_days must be a positive integer' });
  }
  if (isNaN(payAfter) || payAfter < 0 || payAfter > leadDays) {
    return res.status(400).json({ error: 'payment_days_after_order must be between 0 and procurement_lead_days' });
  }
  if (moqProvided && (isNaN(moq) || moq < 1)) {
    return res.status(400).json({ error: 'moq must be a positive integer' });
  }
  try {
    const result = await pool.query(`
      INSERT INTO procurement_assumptions (parent_asin, procurement_lead_days, payment_days_after_order, moq, updated_at)
      VALUES ($1, $2, $3, COALESCE($4, 1), NOW())
      ON CONFLICT (parent_asin) DO UPDATE SET
        procurement_lead_days = $2, payment_days_after_order = $3,
        moq = COALESCE($4, procurement_assumptions.moq, 1),
        updated_at = NOW()
      RETURNING *
    `, [parent_asin, leadDays, payAfter, moq]);
    res.json(result.rows[0]);
  } catch (err) { console.error(err); res.status(500).json({ error: err.message }); }
});

// Inventory — latest FBA stock snapshot per SKU
app.get('/api/inventory', async (req, res) => {
  try {
    // Sales velocity windows for the "days of inventory left" estimate below - a seasonal
    // PY-based forecast rather than a flat trailing average, so a SKU about to enter its high
    // season (e.g. a Christmas item) doesn't read as having ample runway just because the last
    // 90 days were quiet. Base velocity comes from PY's units in the calendar-equivalent NEXT
    // 90 days (i.e. what happened a year ago in the period that seasonally corresponds to
    // what's coming up), then scaled by this SKU's own YoY growth rate (this year's trailing
    // 90D vs PY's same trailing 90D) so a growing or shrinking SKU still gets an accurate
    // forecast, not just last year's raw shape.
    const velocityNow = new Date();
    const fmtDate = (d) => d.toISOString().split('T')[0];
    const cyTrailingEnd = new Date(velocityNow);
    const cyTrailingStart = new Date(velocityNow); cyTrailingStart.setDate(cyTrailingStart.getDate() - 89);
    const pyAnchor = new Date(velocityNow); pyAnchor.setFullYear(pyAnchor.getFullYear() - 1);
    const pyTrailingEnd = new Date(pyAnchor);
    const pyTrailingStart = new Date(pyAnchor); pyTrailingStart.setDate(pyTrailingStart.getDate() - 89);
    const pyForwardStart = new Date(pyAnchor);
    const pyForwardEnd = new Date(pyAnchor); pyForwardEnd.setDate(pyForwardEnd.getDate() + 89);

    const result = await pool.query(`
      WITH sales_velocity AS (
        SELECT aol.sku,
          SUM(CASE WHEN ao.order_date::date BETWEEN $1 AND $2 THEN aol.quantity ELSE 0 END)::int AS cy_trailing_units,
          SUM(CASE WHEN ao.order_date::date BETWEEN $3 AND $4 THEN aol.quantity ELSE 0 END)::int AS py_trailing_units,
          SUM(CASE WHEN ao.order_date::date BETWEEN $5 AND $6 THEN aol.quantity ELSE 0 END)::int AS py_forward_units
        FROM amazon_order_lines aol
        JOIN amazon_orders ao ON ao.amazon_order_id = aol.amazon_order_id
        WHERE ao.status != 'Canceled' AND ao.order_date::date BETWEEN $3 AND $2
        GROUP BY aol.sku
      ),
      latest AS (
        SELECT DISTINCT ON (sku)
          sku, asin, fulfillable_quantity, inbound_working_quantity, inbound_shipped_quantity,
          inbound_receiving_quantity, reserved_quantity, unfulfillable_quantity,
          researching_quantity, total_quantity, snapshot_date
        FROM amazon_inventory_snapshots
        ORDER BY sku, snapshot_date DESC
      ),
      latest_aging AS (
        SELECT DISTINCT ON (sku) sku, age_0_90, age_91_180, age_181_270, age_271_365, age_365_plus
        FROM amazon_inventory_aging
        ORDER BY sku, snapshot_date DESC
      ),
      -- Real £-per-unit MONTHLY surcharge rate, from the most recent LTSF billing cycle only
      -- (not blended across all of history - the per-unit-volume rate drifts over time, and
      -- this is meant to answer "what does this cost every month it stays unsold", i.e. the
      -- current rate, not a stale average from charges months/years ago). LTSF bills monthly,
      -- so every unit still sitting in the 271+/365+ buckets repeats this charge each cycle.
      latest_ltsf_month AS (
        SELECT sku, MAX(snapshot_date) AS latest_date FROM amazon_ltsf_charges GROUP BY sku
      ),
      ltsf_by_sku AS (
        SELECT c.sku,
          SUM(-c.amount)::numeric(12,4) AS total_surcharge_gbp,
          SUM(NULLIF(c.raw_json->>'qty-charged', '')::numeric) AS total_qty_charged
        FROM amazon_ltsf_charges c
        JOIN latest_ltsf_month m ON m.sku = c.sku AND c.snapshot_date = m.latest_date
        GROUP BY c.sku
      ),
      global_rate AS (
        -- Latest global billing cycle's blended rate, for SKUs with no charge history of
        -- their own yet.
        SELECT (SUM(-amount) / NULLIF(SUM(NULLIF(raw_json->>'qty-charged', '')::numeric), 0))::numeric(12,4) AS rate_per_unit
        FROM amazon_ltsf_charges
        WHERE snapshot_date = (SELECT MAX(snapshot_date) FROM amazon_ltsf_charges)
      ),
      -- sku_parameters.product_name is never populated on this account - fall back to the
      -- real Amazon listing title captured per order line, which is populated for every SKU
      -- that's ever sold.
      order_title AS (
        SELECT DISTINCT ON (sku) sku, title
        FROM amazon_order_lines
        WHERE title IS NOT NULL
        ORDER BY sku, synced_at DESC
      )
      SELECT
        l.sku,
        COALESCE(l.asin, sp.asin) AS asin,
        sp.image_url,
        COALESCE(sp.product_name, ot.title) AS product_title,
        l.fulfillable_quantity::int AS sellable,
        (l.inbound_working_quantity + l.inbound_shipped_quantity + l.inbound_receiving_quantity)::int AS inbound,
        l.unfulfillable_quantity::int AS damaged,
        (l.reserved_quantity + l.researching_quantity)::int AS other,
        l.total_quantity::int AS total,
        l.snapshot_date,
        COALESCE(la.age_0_90, 0)::int AS age_0_90,
        COALESCE(la.age_91_180, 0)::int AS age_91_180,
        COALESCE(la.age_181_270, 0)::int AS age_181_270,
        COALESCE(la.age_271_365, 0)::int AS age_271_365,
        COALESCE(la.age_365_plus, 0)::int AS age_365_plus,
        COALESCE(
          ltsf.total_surcharge_gbp / NULLIF(ltsf.total_qty_charged, 0),
          (SELECT rate_per_unit FROM global_rate),
          0
        )::numeric(12,4) AS rate_per_unit_gbp,
        COALESCE(sv.cy_trailing_units, 0)::int AS cy_trailing_units,
        COALESCE(sv.py_trailing_units, 0)::int AS py_trailing_units,
        COALESCE(sv.py_forward_units, 0)::int AS py_forward_units
      FROM latest l
      LEFT JOIN sku_parameters sp ON sp.sku = l.sku
      LEFT JOIN latest_aging la ON la.sku = l.sku
      LEFT JOIN ltsf_by_sku ltsf ON ltsf.sku = l.sku
      LEFT JOIN order_title ot ON ot.sku = l.sku
      LEFT JOIN sales_velocity sv ON sv.sku = l.sku
      ORDER BY l.total_quantity DESC
    `, [fmtDate(cyTrailingStart), fmtDate(cyTrailingEnd), fmtDate(pyTrailingStart), fmtDate(pyTrailingEnd), fmtDate(pyForwardStart), fmtDate(pyForwardEnd)]);

    const reportingCurrency = await getReportingCurrency();
    const today = new Date().toISOString().split('T')[0];
    const fxRate = await getFxRate('GBP', reportingCurrency, today);
    const sym = { GBP: '£', USD: '$', EUR: '€' }[reportingCurrency] || '£';

    // Reconcile the age-bucket breakdown (from the separate Inventory Planning report) to sum
    // to `sellable` (from the live Inventory API) rather than showing two Amazon sources that
    // were fetched independently and won't line up. Inbound units are excluded on purpose -
    // they aren't in a fulfillment center yet, so "age" doesn't apply to them. The bucket
    // *shape* (relative proportions) comes from Amazon's real aging report; only the total is
    // re-anchored to the trusted sellable count.
    const AGE_KEYS = ['age_0_90', 'age_91_180', 'age_181_270', 'age_271_365', 'age_365_plus'];
    const rows = result.rows.map(r => {
      const sellable = parseInt(r.sellable || 0);
      const rawBuckets = AGE_KEYS.map(k => parseInt(r[k] || 0));
      const rawTotal = rawBuckets.reduce((s, v) => s + v, 0);
      let buckets = rawBuckets;
      if (rawTotal > 0 && sellable > 0) {
        buckets = rawBuckets.map(v => Math.round((v / rawTotal) * sellable));
        // Rounding can leave the scaled buckets a unit or two off `sellable` - correct the
        // largest bucket so the row's own numbers always sum exactly.
        const scaledTotal = buckets.reduce((s, v) => s + v, 0);
        const diff = sellable - scaledTotal;
        if (diff !== 0) {
          const maxIdx = buckets.indexOf(Math.max(...buckets));
          buckets[maxIdx] += diff;
        }
      } else if (rawTotal === 0) {
        buckets = AGE_KEYS.map(() => 0); // no aging data synced yet - nothing to distribute
      }
      // Accumulated units already old enough to be billed the long-term storage surcharge
      // (271-365 + 365+) - LTSF is a recurring MONTHLY charge, so every one of these units
      // repeats this cost again next cycle for as long as it stays unsold.
      const agedUnits = buckets[3] + buckets[4];
      const monthlySurcharge = agedUnits * parseFloat(r.rate_per_unit_gbp || 0) * fxRate;

      // Days of inventory left = sellable units / projected daily sales velocity. Velocity is a
      // seasonal PY forecast, not a flat trailing average: base = PY's units in the
      // calendar-equivalent NEXT 90 days (what happened a year ago in the period that
      // seasonally corresponds to what's coming), scaled by this SKU's own YoY growth rate
      // (this year's trailing 90D vs PY's same trailing 90D). Falls back to a flat trailing-90D
      // rate for SKUs with no comparable PY window (e.g. launched within the last year).
      const cyTrailingUnits = parseInt(r.cy_trailing_units || 0, 10);
      const pyTrailingUnits = parseInt(r.py_trailing_units || 0, 10);
      const pyForwardUnits = parseInt(r.py_forward_units || 0, 10);
      let dailyVelocity;
      if (pyForwardUnits > 0) {
        const growthPct = pyTrailingUnits > 0 ? (cyTrailingUnits - pyTrailingUnits) / pyTrailingUnits : 0;
        dailyVelocity = Math.max(0, (pyForwardUnits / 90) * (1 + growthPct));
      } else if (cyTrailingUnits > 0) {
        dailyVelocity = cyTrailingUnits / 90;
      } else {
        dailyVelocity = 0;
      }
      const daysOfInventory = dailyVelocity > 0 ? sellable / dailyVelocity : null;

      const out = {
        ...r,
        surcharge_monthly: monthlySurcharge.toFixed(2),
        daily_velocity: dailyVelocity.toFixed(2),
        days_of_inventory: daysOfInventory === null ? null : Math.round(daysOfInventory),
      };
      AGE_KEYS.forEach((k, i) => { out[k] = buckets[i]; });
      delete out.rate_per_unit_gbp;
      delete out.cy_trailing_units;
      delete out.py_trailing_units;
      delete out.py_forward_units;
      return out;
    });

    res.json({ currency_symbol: sym, rows });
  } catch (err) { console.error(err); res.status(500).json({ error: err.message }); }
});

// Same status -> assumed-remaining-transit-days mapping as sales-forecast-service's
// pipeline.STATUS_REMAINING_DAYS (kept in sync by hand, different runtime). Amazon
// essentially never gives a real per-shipment ETA on this account
// (confirmed_need_by_date comes back null on every shipment synced so far), so how much
// transit time is left is ASSUMED from the shipment's status alone - a stated business
// assumption, not a measured fact. CLOSED/CANCELLED/DELETED/ERROR are deliberately absent
// (CLOSED = fully received, already in the live inventory snapshot; the other three mean
// the units are never coming).
const INBOUND_STATUS_REMAINING_DAYS = {
  WORKING: 21, SHIPPED: 14, IN_TRANSIT: 7, DELIVERED: 3, CHECKED_IN: 2, RECEIVING: 1,
};

// Real pending inbound units (shipped but not yet fully received), grouped by SKU with an
// assumed arrival day-offset from today - shared by /api/procurement-risk (informational)
// and /api/cashflow's procurement simulation (as real starting pending-arrivals, so it
// doesn't simulate a redundant reorder for stock that's already on the way).
async function fetchPendingInboundBySku() {
  const result = await pool.query(`
    SELECT i.sku, s.shipment_status,
      SUM(GREATEST(i.quantity_shipped - i.quantity_received, 0))::int AS qty
    FROM amazon_inbound_shipment_items i
    JOIN amazon_inbound_shipments s ON s.shipment_id = i.shipment_id
    WHERE s.shipment_status NOT IN ('CLOSED', 'CANCELLED', 'DELETED', 'ERROR')
    GROUP BY i.sku, s.shipment_status
    HAVING SUM(GREATEST(i.quantity_shipped - i.quantity_received, 0)) > 0
  `);
  const bySku = new Map();
  for (const r of result.rows) {
    const days = INBOUND_STATUS_REMAINING_DAYS[r.shipment_status];
    if (days === undefined) continue;
    if (!bySku.has(r.sku)) bySku.set(r.sku, []);
    bySku.get(r.sku).push({ day: days, qty: r.qty, status: r.shipment_status });
  }
  return bySku;
}

// Inbound FBA shipments (replenishment pipeline) - per-shipment status/destination/dates from
// amazon_inbound_shipments, with each shipment's SKU/quantity lines rolled up from
// amazon_inbound_shipment_items. Both tables are synced by amazon-spapi-proxy's
// /sync-inbound-shipments job; see its own comments for what the Amazon API does and doesn't
// expose (notably: no single "ETA" field, only ShipmentStatus + an often-null
// ConfirmedNeedByDate).
app.get('/api/shipments', async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT
        s.shipment_id, s.shipment_name, s.destination_fc, s.shipment_status,
        s.confirmed_need_by_date, s.synced_at,
        COALESCE(json_agg(
          json_build_object(
            'sku', it.sku,
            'product_title', COALESCE(sp.product_name, ot.title),
            'quantity_shipped', it.quantity_shipped,
            'quantity_received', it.quantity_received
          ) ORDER BY it.sku
        ) FILTER (WHERE it.sku IS NOT NULL), '[]') AS items
      FROM amazon_inbound_shipments s
      LEFT JOIN amazon_inbound_shipment_items it ON it.shipment_id = s.shipment_id
      LEFT JOIN sku_parameters sp ON sp.sku = it.sku
      LEFT JOIN LATERAL (
        SELECT title FROM amazon_order_lines WHERE sku = it.sku AND title IS NOT NULL
        ORDER BY synced_at DESC LIMIT 1
      ) ot ON true
      GROUP BY s.shipment_id, s.shipment_name, s.destination_fc, s.shipment_status,
        s.confirmed_need_by_date, s.synced_at
      ORDER BY s.synced_at DESC
    `);

    const rows = result.rows.map(r => ({
      ...r,
      units_shipped: r.items.reduce((sum, i) => sum + (parseInt(i.quantity_shipped) || 0), 0),
      units_received: r.items.reduce((sum, i) => sum + (parseInt(i.quantity_received) || 0), 0),
    }));

    const lastSync = await pool.query(`SELECT last_synced_at, status, last_error FROM sync_state WHERE source = 'amazon_inbound_shipments'`);
    res.json({ rows, sync: lastSync.rows[0] || null });
  } catch (err) { console.error(err); res.status(500).json({ error: err.message }); }
});

// Same nth-weekday-of-month rule sales-forecast-service's forecast.py uses for Black
// Friday/Cyber Monday (the 4th Thursday of November) - ported here (not shared, different
// runtime) so "when's the next seasonal event" agrees between what the forecast model
// treats as a recurring spike and what this route/the chatbot tells the user about.
// weekday: 0=Sunday..6=Saturday (JS Date convention, unlike Python's Monday=0).
function nthWeekdayOfMonth(year, month, weekday, n) {
  const first = new Date(Date.UTC(year, month - 1, 1));
  const day = 1 + ((weekday - first.getUTCDay() + 7) % 7) + 7 * (n - 1);
  return new Date(Date.UTC(year, month - 1, day));
}

// Same recurring-event calendar as forecast.py's event_window_for_date (kept in sync by
// hand - see that function's own docstring for why each window is shaped the way it is).
// Returns events starting within the next `horizonDays` (or already under way - up to 5
// days into an event still counts as "upcoming" for a procurement conversation).
function upcomingSeasonalEvents(from, horizonDays = 120) {
  const events = [];
  for (const year of [from.getUTCFullYear(), from.getUTCFullYear() + 1]) {
    const bfStart = nthWeekdayOfMonth(year, 11, 4, 4); // Thursday=4
    events.push({ label: 'Black Friday / Cyber Monday', start: bfStart, end: new Date(bfStart.getTime() + 4 * 86400000) });
    events.push({ label: 'Prime Day', start: new Date(Date.UTC(year, 6, 1)), end: new Date(Date.UTC(year, 6, 20)) });
    events.push({ label: 'Prime Big Deal Days', start: new Date(Date.UTC(year, 9, 1)), end: new Date(Date.UTC(year, 9, 20)) });
    events.push({ label: 'Christmas', start: new Date(Date.UTC(year, 11, 1)), end: new Date(Date.UTC(year, 11, 26)) });
  }
  return events
    .map(e => ({ ...e, days_until_start: Math.round((e.start - from) / 86400000) }))
    .filter(e => e.days_until_start >= -5 && e.days_until_start <= horizonDays)
    .sort((a, b) => a.days_until_start - b.days_until_start)
    .map(e => ({
      label: e.label,
      start_date: e.start.toISOString().split('T')[0],
      end_date: e.end.toISOString().split('T')[0],
      days_until_start: e.days_until_start,
    }));
}

// Procurement risk, per SKU: current sellable stock, units already shipped but not yet
// received (pending inbound - see /api/shipments), the same PY-seasonal daily-velocity
// figure /api/inventory and sales-forecast-service both use, and whether
// sales-forecast-service's own supply-constrained model has ALREADY detected a stock-out
// dip in this SKU's next-90-day forecast (sales_forecast.model_used carries a
// +supply_constrained or +eol_cutoff suffix on any day it applied - see that service's
// forecast.py). Built for the AI chatbot (get_procurement_risk tool in chat.js) to reason
// about restocking, especially ahead of a seasonal demand spike - this route only surfaces
// the underlying numbers, not a canned recommendation; the chatbot forms that from context
// in the conversation.
app.get('/api/procurement-risk', async (req, res) => {
  try {
    const result = await pool.query(`
      WITH latest_inv AS (
        SELECT DISTINCT ON (sku) sku, asin, fulfillable_quantity::int AS sellable
        FROM amazon_inventory_snapshots
        ORDER BY sku, snapshot_date DESC
      ),
      -- Same three windows as sales-forecast-service's _seasonal_velocity input query
      -- (db.fetch_supply_inputs) - kept in sync by hand so both agree on "how fast is
      -- this SKU selling".
      cy_trailing AS (
        SELECT aol.sku, SUM(aol.quantity)::int AS units
        FROM amazon_order_lines aol
        JOIN amazon_orders ao ON ao.amazon_order_id = aol.amazon_order_id
        WHERE ao.status != 'Canceled' AND ao.order_date::date >= CURRENT_DATE - 89
        GROUP BY aol.sku
      ),
      py_trailing AS (
        SELECT aol.sku, SUM(aol.quantity)::int AS units
        FROM amazon_order_lines aol
        JOIN amazon_orders ao ON ao.amazon_order_id = aol.amazon_order_id
        WHERE ao.status != 'Canceled'
          AND ao.order_date::date BETWEEN (CURRENT_DATE - INTERVAL '1 year' - INTERVAL '89 days')::date AND (CURRENT_DATE - INTERVAL '1 year')::date
        GROUP BY aol.sku
      ),
      py_forward AS (
        SELECT aol.sku, SUM(aol.quantity)::int AS units
        FROM amazon_order_lines aol
        JOIN amazon_orders ao ON ao.amazon_order_id = aol.amazon_order_id
        WHERE ao.status != 'Canceled'
          AND ao.order_date::date BETWEEN (CURRENT_DATE - INTERVAL '1 year')::date AND (CURRENT_DATE - INTERVAL '1 year' + INTERVAL '89 days')::date
        GROUP BY aol.sku
      ),
      forecast_flags AS (
        -- COUNT(DISTINCT forecast_date), not COUNT(*) - sales_forecast can now hold
        -- several rows per (sku, date), one per country (each forecast independently -
        -- see sales-forecast-service/pipeline.run()); this is an account-wide "how many
        -- of the next 90 days are constrained" figure, so a day flagged in two countries
        -- still only counts once.
        SELECT sku,
          COUNT(DISTINCT forecast_date) FILTER (WHERE model_used LIKE '%supply_constrained%' OR model_used LIKE '%eol_cutoff%')::int AS constrained_days_next_90,
          MIN(forecast_date) FILTER (WHERE model_used LIKE '%supply_constrained%' OR model_used LIKE '%eol_cutoff%') AS first_constrained_date
        FROM sales_forecast
        WHERE forecast_date::date BETWEEN CURRENT_DATE AND CURRENT_DATE + INTERVAL '90 days'
        GROUP BY sku
      ),
      order_title AS (
        SELECT DISTINCT ON (sku) sku, title
        FROM amazon_order_lines
        WHERE title IS NOT NULL
        ORDER BY sku, synced_at DESC
      )
      SELECT
        li.sku, li.asin, COALESCE(sp.product_name, ot.title) AS product_title,
        COALESCE(li.sellable, 0) AS sellable,
        COALESCE(cy.units, 0) AS cy_trailing_units,
        COALESCE(pyt.units, 0) AS py_trailing_units,
        COALESCE(pyf.units, 0) AS py_forward_units,
        COALESCE(ff.constrained_days_next_90, 0) AS constrained_days_next_90,
        ff.first_constrained_date
      FROM latest_inv li
      LEFT JOIN cy_trailing cy ON cy.sku = li.sku
      LEFT JOIN py_trailing pyt ON pyt.sku = li.sku
      LEFT JOIN py_forward pyf ON pyf.sku = li.sku
      LEFT JOIN forecast_flags ff ON ff.sku = li.sku
      LEFT JOIN sku_parameters sp ON sp.sku = li.sku
      LEFT JOIN LATERAL (
        SELECT title FROM amazon_order_lines WHERE sku = li.sku AND title IS NOT NULL
        ORDER BY synced_at DESC LIMIT 1
      ) ot ON true
    `);

    const pendingInboundBySku = await fetchPendingInboundBySku();
    const pendingByStatus = {};
    for (const [sku, entries] of pendingInboundBySku) {
      pendingByStatus[sku] = entries.map(e => ({ status: e.status, qty: e.qty }));
    }

    // Same PY-seasonal-adjusted velocity formula as /api/inventory's "days of inventory
    // left" and sales-forecast-service's _seasonal_velocity - ported (not shared, three
    // different call sites in two different runtimes), so all three agree.
    const seasonalVelocity = (row) => {
      const cy = row.cy_trailing_units, pyTrailing = row.py_trailing_units, pyForward = row.py_forward_units;
      if (pyForward > 0) {
        const growth = pyTrailing > 0 ? (cy - pyTrailing) / pyTrailing : 0;
        return Math.max(0, (pyForward / 90) * (1 + growth));
      }
      if (cy > 0) return cy / 90;
      return 0;
    };

    const rows = result.rows.map(r => {
      const velocity = seasonalVelocity(r);
      const pendingUnits = (pendingInboundBySku.get(r.sku) || []).reduce((sum, e) => sum + e.qty, 0);
      const daysOfStock = velocity > 0 ? r.sellable / velocity : null;
      const daysOfStockWithPending = velocity > 0 ? (r.sellable + pendingUnits) / velocity : null;
      return {
        sku: r.sku,
        asin: r.asin,
        product_title: r.product_title,
        sellable: r.sellable,
        pending_units: pendingUnits,
        pending_by_status: pendingByStatus[r.sku] || [],
        daily_velocity_units: Math.round(velocity * 100) / 100,
        days_of_stock: daysOfStock === null ? null : Math.round(daysOfStock),
        days_of_stock_with_pending: daysOfStockWithPending === null ? null : Math.round(daysOfStockWithPending),
        forecast_constrained_days_next_90: r.constrained_days_next_90,
        forecast_first_constrained_date: r.first_constrained_date,
      };
    }).sort((a, b) => {
      const av = a.days_of_stock === null ? Infinity : a.days_of_stock;
      const bv = b.days_of_stock === null ? Infinity : b.days_of_stock;
      return av - bv;
    });

    res.json({ rows, upcoming_events: upcomingSeasonalEvents(new Date()) });
  } catch (err) { console.error(err); res.status(500).json({ error: err.message }); }
});

// Inventory units + £ value over time, optionally filtered to a single SKU.
// Value uses each SKU's current COGS rate (itemized, falling back to flat unit_cogs) applied
// uniformly across history - not date-matched to historical cogs_entries like the P&L pages,
// since this is a present-day valuation of past stock levels, not a historical revenue figure.
app.get('/api/inventory/history', async (req, res) => {
  const { sku } = req.query;
  try {
    const result = await pool.query(`
      SELECT
        s.snapshot_date,
        SUM(s.total_quantity)::int AS units,
        SUM(s.fulfillable_quantity)::int AS sellable_units,
        SUM(s.total_quantity * (
          COALESCE(
          NULLIF(sp.cogs_standard, 0),
          CASE WHEN COALESCE(sp.cogs_standard,0)+COALESCE(sp.cogs_freight,0)+COALESCE(sp.cogs_demurrage,0)+COALESCE(sp.cogs_quality,0)+COALESCE(sp.cogs_other,0) = 0
            THEN COALESCE(sp.unit_cogs, 0) ELSE 0 END, 0)
          + COALESCE(NULLIF(sp.cogs_freight,   0), 0)
          + COALESCE(NULLIF(sp.cogs_demurrage, 0), 0)
          + COALESCE(NULLIF(sp.cogs_quality,   0), 0)
          + COALESCE(NULLIF(sp.cogs_other,     0), 0)
        ))::numeric(12,2) AS value_gbp,
        SUM(s.fulfillable_quantity * (
          COALESCE(
          NULLIF(sp.cogs_standard, 0),
          CASE WHEN COALESCE(sp.cogs_standard,0)+COALESCE(sp.cogs_freight,0)+COALESCE(sp.cogs_demurrage,0)+COALESCE(sp.cogs_quality,0)+COALESCE(sp.cogs_other,0) = 0
            THEN COALESCE(sp.unit_cogs, 0) ELSE 0 END, 0)
          + COALESCE(NULLIF(sp.cogs_freight,   0), 0)
          + COALESCE(NULLIF(sp.cogs_demurrage, 0), 0)
          + COALESCE(NULLIF(sp.cogs_quality,   0), 0)
          + COALESCE(NULLIF(sp.cogs_other,     0), 0)
        ))::numeric(12,2) AS sellable_value_gbp
      FROM amazon_inventory_snapshots s
      LEFT JOIN sku_parameters sp ON sp.sku = s.sku
      WHERE $1::text IS NULL OR s.sku = $1
      GROUP BY s.snapshot_date
      ORDER BY s.snapshot_date
    `, [sku || null]);

    const reportingCurrency = await getReportingCurrency();
    const today = new Date().toISOString().split('T')[0];
    const fxRate = await getFxRate('GBP', reportingCurrency, today);
    const sym = { GBP: '£', USD: '$', EUR: '€' }[reportingCurrency] || '£';

    res.json({
      currency_symbol: sym,
      rows: result.rows.map(r => ({
        snapshot_date: r.snapshot_date,
        units: r.units,
        sellable_units: r.sellable_units,
        value: (parseFloat(r.value_gbp || 0) * fxRate).toFixed(2),
        sellable_value: (parseFloat(r.sellable_value_gbp || 0) * fxRate).toFixed(2),
      })),
    });
  } catch (err) { console.error(err); res.status(500).json({ error: err.message }); }
});

// Sell-through rate per month: units sold that month / units on hand that month (as a %).
// Built entirely from data already synced (orders + inventory snapshots) - no new Amazon
// report needed, unlike the aging endpoint below.
app.get('/api/inventory/sell-through', async (req, res) => {
  const { sku } = req.query;
  try {
    const result = await pool.query(`
      WITH monthly_sales AS (
        SELECT date_trunc('month', ao.order_date)::date AS month, aol.sku, SUM(aol.quantity) AS qty
        FROM amazon_order_lines aol
        JOIN amazon_orders ao ON ao.amazon_order_id = aol.amazon_order_id
        WHERE ao.status != 'Canceled' AND ($1::text IS NULL OR aol.sku = $1)
        GROUP BY 1, 2
        UNION ALL
        SELECT date_trunc('month', sol.order_date)::date AS month, sol.sku, SUM(sol.quantity) AS qty
        FROM shopify_order_lines sol
        WHERE $1::text IS NULL OR sol.sku = $1
        GROUP BY 1, 2
      ),
      sales_by_month AS (
        SELECT month, SUM(qty)::int AS units_sold FROM monthly_sales GROUP BY month
      ),
      latest_snapshot_per_month AS (
        SELECT date_trunc('month', snapshot_date)::date AS month, MAX(snapshot_date) AS latest_date
        FROM amazon_inventory_snapshots
        WHERE $1::text IS NULL OR sku = $1
        GROUP BY 1
      ),
      inventory_by_month AS (
        SELECT l.month, SUM(s.total_quantity)::int AS units_on_hand
        FROM latest_snapshot_per_month l
        JOIN amazon_inventory_snapshots s ON s.snapshot_date = l.latest_date
        WHERE $1::text IS NULL OR s.sku = $1
        GROUP BY l.month
      )
      SELECT
        i.month AS snapshot_date,
        i.units_on_hand,
        COALESCE(s.units_sold, 0) AS units_sold,
        CASE WHEN i.units_on_hand > 0 THEN ROUND(COALESCE(s.units_sold,0)::numeric / i.units_on_hand * 100, 1) ELSE 0 END AS sell_through_pct
      FROM inventory_by_month i
      LEFT JOIN sales_by_month s ON s.month = i.month
      ORDER BY i.month
    `, [sku || null]);
    res.json(result.rows);
  } catch (err) { console.error(err); res.status(500).json({ error: err.message }); }
});

// Cash reconciliation — Amazon-only, one row per settled bi-weekly payout period, comparing
// what Amazon actually reported for that settlement (from amazon_payouts, straight from their
// FinancialEventGroupList) against what our own synced data says happened over the same window.
// Deliberately narrow in scope per the actual ask: no COGS, no Shopify, no reserve/carry-over
// balance bridging (beginning_balance/net_transfer) - just "is our number close to Amazon's
// number for this settlement period," using only settled fees (is_estimated_fee = false) and
// non-cancelled orders, so a real data gap isn't masked by orders/fees that haven't settled yet.
// Deliberately RAW/VAT-inclusive on both sides (no vat_divisor/vat_divisor_seller applied) -
// this compares against literal cash Amazon moved, not the VAT-exclusive figures the rest of
// the app may show a VAT-registered client for reporting purposes.
app.get('/api/cash-reconciliation', async (req, res) => {
  const { from, to } = req.query;
  const dateFrom = from || '2020-01-01';
  const dateTo = to || new Date().toISOString().split('T')[0];
  try {
    const result = await pool.query(`
      WITH periods AS (
        SELECT
          financial_event_group_id,
          ledger_close_date::date AS period_end,
          fund_transfer_date::date AS fund_transfer_date,
          total_sales AS amz_sales,
          total_refunds AS amz_refunds,
          total_fees AS amz_fees,
          total_other AS amz_other,
          LAG(ledger_close_date::date) OVER (ORDER BY ledger_close_date) AS period_start
        FROM amazon_payouts
        WHERE fund_transfer_date IS NOT NULL AND ledger_close_date IS NOT NULL
      ),
      bounded_periods AS (
        -- Drops the very first settlement period on record - it has no prior period to bound
        -- its start date, so we can't know which orders/fees belong to it without guessing.
        SELECT * FROM periods
        WHERE period_start IS NOT NULL AND period_end BETWEEN $1 AND $2
      ),
      our_refunds AS (
        SELECT financial_event_group_id, SUM(amount_refunded) AS refunds
        FROM amazon_order_line_refunds
        GROUP BY 1
      ),
      our_account_fees AS (
        -- Unlike the P&L page, FBALongTermStorageFee is NOT excluded here - this is a cash-basis
        -- reconciliation, so the settlement-dated fee from Financial Events (what actually got
        -- deducted this period) is the right number, not the accrual-dated snapshot report P&L uses.
        SELECT financial_event_group_id, SUM(amount) AS fees
        FROM amazon_account_fees
        WHERE fee_type NOT IN ('ReserveDebit', 'ReserveCredit') AND event_source != 'Adjustment'
        GROUP BY 1
      )
      SELECT
        bp.financial_event_group_id, bp.period_start, bp.period_end, bp.fund_transfer_date,
        bp.amz_sales, bp.amz_refunds, bp.amz_fees, bp.amz_other,
        COALESCE(orl.our_sales, 0) AS our_sales,
        COALESCE(orl.our_line_fees, 0) AS our_line_fees,
        COALESCE(orl.has_unsettled, false) AS has_unsettled_fees,
        COALESCE(rf.refunds, 0) AS our_refunds,
        COALESCE(af.fees, 0) AS our_account_fees
      FROM bounded_periods bp
      LEFT JOIN LATERAL (
        SELECT
          SUM(aol.unit_price * aol.quantity + COALESCE(aol.shipping_price,0)) AS our_sales,
          SUM(COALESCE(aol.fee_commission,0) + COALESCE(aol.fee_fba_fulfillment,0) + COALESCE(aol.fee_fixed_closing,0) +
              COALESCE(aol.fee_variable_closing,0) + COALESCE(aol.fee_digital_services,0) + COALESCE(aol.fee_giftwrap_chargeback,0) +
              COALESCE(aol.fee_shipping_chargeback,0)) FILTER (WHERE COALESCE(aol.is_estimated_fee, false) = false) AS our_line_fees,
          BOOL_OR(COALESCE(aol.is_estimated_fee, false)) AS has_unsettled
        FROM amazon_order_lines aol
        JOIN amazon_orders ao ON ao.amazon_order_id = aol.amazon_order_id
        WHERE ao.order_date::date > bp.period_start AND ao.order_date::date <= bp.period_end
          AND ao.status != 'Canceled'
      ) orl ON true
      LEFT JOIN our_refunds rf ON rf.financial_event_group_id = bp.financial_event_group_id
      LEFT JOIN our_account_fees af ON af.financial_event_group_id = bp.financial_event_group_id
      ORDER BY bp.period_end DESC
    `, [dateFrom, dateTo]);

    const reportingCurrency = await getReportingCurrency();
    const fxRate = await getPeriodRate('GBP', reportingCurrency, dateFrom, dateTo);
    const fx = (n) => (parseFloat(n) || 0) * fxRate;

    const rows = result.rows.map(r => {
      const amazonNet = fx(r.amz_sales) - fx(r.amz_refunds) - fx(r.amz_fees) + fx(r.amz_other);
      // our_line_fees (from amazon_order_lines columns) is a POSITIVE magnitude; our_account_fees
      // (from amazon_account_fees.amount) is NEGATIVE-signed for costs - opposite conventions.
      // Total fee cost as a positive magnitude (matching amz_fees) is our_line_fees minus the
      // (already-negative) account fees, i.e. our_line_fees - our_account_fees, not their sum -
      // summing them was silently netting a charge against a cost instead of adding both costs.
      const ourAccountFeesMagnitude = -fx(r.our_account_fees); // sign-flip to a positive cost, matching our_line_fees
      const ourFeesTotal = fx(r.our_line_fees) + ourAccountFeesMagnitude;
      const ourNet = fx(r.our_sales) - fx(r.our_refunds) - ourFeesTotal;
      const gap = ourNet - amazonNet;
      const gapPct = amazonNet !== 0 ? (gap / Math.abs(amazonNet)) * 100 : null;
      return {
        financial_event_group_id: r.financial_event_group_id,
        period_start: r.period_start,
        period_end: r.period_end,
        fund_transfer_date: r.fund_transfer_date,
        has_unsettled_fees: r.has_unsettled_fees,
        amazon: {
          sales: fx(r.amz_sales).toFixed(2),
          refunds: fx(r.amz_refunds).toFixed(2),
          fees: fx(r.amz_fees).toFixed(2),
          other: fx(r.amz_other).toFixed(2),
          net: amazonNet.toFixed(2),
        },
        ours: {
          sales: fx(r.our_sales).toFixed(2),
          refunds: fx(r.our_refunds).toFixed(2),
          fees: ourFeesTotal.toFixed(2),
          // account_fees_only is the one genuinely precise fee sub-total (exact join via
          // financial_event_group_id, unlike line_fees which - like Sales - is only date-range
          // approximated since amazon_order_lines carries no settlement-group link). Exposed
          // separately so the UI doesn't present the whole (partly-approximate) Fees figure as
          // if it were as trustworthy as Refunds.
          account_fees_only: ourAccountFeesMagnitude.toFixed(2),
          line_fees_only: fx(r.our_line_fees).toFixed(2),
          net: ourNet.toFixed(2),
        },
        gap: gap.toFixed(2),
        gap_pct: gapPct === null ? null : gapPct.toFixed(2),
      };
    });

    // Cumulative summary across all returned periods — Sales specifically is only date-range
    // approximated per period (amazon_order_lines has no financial_event_group_id to join
    // exactly, unlike refunds/account fees), so an individual period's Sales gap can look noisy
    // (orders near a period boundary shifting between periods depending on shipment lag) even
    // when the underlying data is fine. That noise mostly cancels out in aggregate, so the
    // summed total across the selected range is the more trustworthy "is there a real gap" signal
    // than any single period row.
    const sum = (key) => rows.reduce((s, r) => s + parseFloat(r[key] || 0), 0);
    const sumPath = (obj, key) => rows.reduce((s, r) => s + parseFloat(obj(r)[key] || 0), 0);
    const summary = {
      periods: rows.length,
      amazon: {
        sales: sumPath(r => r.amazon, 'sales').toFixed(2),
        refunds: sumPath(r => r.amazon, 'refunds').toFixed(2),
        fees: sumPath(r => r.amazon, 'fees').toFixed(2),
        net: sumPath(r => r.amazon, 'net').toFixed(2),
      },
      ours: {
        sales: sumPath(r => r.ours, 'sales').toFixed(2),
        refunds: sumPath(r => r.ours, 'refunds').toFixed(2),
        fees: sumPath(r => r.ours, 'fees').toFixed(2),
        net: sumPath(r => r.ours, 'net').toFixed(2),
      },
      gap: sum('gap').toFixed(2),
    };
    const summaryAmazonNet = parseFloat(summary.amazon.net);
    summary.gap_pct = summaryAmazonNet !== 0 ? ((parseFloat(summary.gap) / Math.abs(summaryAmazonNet)) * 100).toFixed(2) : null;

    res.json({ rows, summary, currency_symbol: currencySymbol(reportingCurrency) });
  } catch (err) { console.error(err); res.status(500).json({ error: err.message }); }
});

// ─── PVM (Price / Volume / Mix) ───────────────────────────────────────────
// Decomposes the change in Revenue or Margin between two scenario periods into
// price, volume and mix effects.
//
//   Price  = Σ over members of (price2ₘ − price1ₘ) × volume2ₘ   ← per member
//   Volume = (volume2 − volume1) × blendedPrice1                ← on the blend
//   Mix    = totalDelta − Price − Volume                        (balancing figure)
//
// The two terms are deliberately evaluated at DIFFERENT granularities, and that is
// the whole point. Evaluate both on the same blended average and the algebra
// collapses — (avgP2−avgP1)V2 + (V2−V1)avgP1 == Value2 − Value1 identically — so
// the residual would always be exactly zero and there would be no mix to report.
// Pricing the volume term at the blended average instead leaves precisely the
// cross-member effect behind: each member's mix works out to
//   (volume2ₘ − volume1ₘ) × (price1ₘ − blendedPrice1)
// i.e. growth in members priced above the blend lifts mix, growth in members below
// it drags mix down. Members' price/volume/mix therefore sum exactly to the totals.
//
// blendedPrice1 is ONE reference — the whole filtered selection's own blended price,
// not recomputed per group — so a member's mix can only ever reflect where IT sits
// relative to the overall blend, not some drill-down-relative story. (An alternative,
// group-relative version was tried and reverted: it made mix react to how the table
// happens to be grouped, which was more confusing than useful in practice.)
//
// "Price" generalises to "value per unit": net revenue per unit in revenue mode,
// gross profit per unit in margin mode.
//
// Value definitions deliberately match /api/product-breakdown so PVM ties back to
// the rest of the dashboard: net_revenue is VAT-excluded gross less discounts less
// refunds (refunds attributed by refund_date, per the dashboard's convention), and
// gross profit is net_revenue − COGS − Amazon fees.
// ──────────────────────────────────────────────────────────────────────────

// Base rows for one period at (country, sku) granularity — the finest grain any of
// the three hierarchy levels needs, so both scenarios and every level roll up from
// the same numbers.
async function pvmBaseRows(dateFrom, dateTo, channel, excludeVine = false) {
  // When excluding Vine, zero out each vine-classified line's units/COGS/fees — NOT its
  // revenue. Per product decision: a vine line's net_before_refunds contribution stays
  // exactly as computed (whatever that already is) so toggling this on moves margin and
  // per-unit price by removing cost/volume, not by changing the revenue total. That's why
  // this is a per-row CASE-zeroing (zeroIfVine below), not a WHERE-clause filter — a
  // filter would drop the row's revenue along with everything else.
  // Keyed on order_item_id (the order line's own unique key), matching
  // v_amazon_vine_order_lines' classification (see that view — VINE ORDER
  // CLASSIFICATION, above). Vine-refund interplay needs no special handling: the view
  // already excludes any line matched in amazon_order_line_refunds, so a vine-classified
  // line never overlaps with amazon_refunds below, and non-vine refunds are untouched.
  const vineJoin = excludeVine
    ? `LEFT JOIN v_amazon_vine_order_lines vine ON vine.order_item_id = aol.order_item_id`
    : '';
  // No-op wrapper when the toggle is off.
  const zeroIfVine = (expr) => excludeVine ? `(CASE WHEN vine.order_item_id IS NOT NULL THEN 0 ELSE ${expr} END)` : expr;
  // Itemised per-unit COGS, converted to GBP at the order-date rate. Same expression
  // used by /api/product-breakdown — kept identical so margins agree across pages.
  // Split into a "standard" bucket (base unit cost + demurrage/quality/other, which are
  // rare and not worth their own PVM driver) and freight, since the margin-rate bridge
  // decomposes Std COGS and Freight as separate drivers.
  const cogsStdExpr = `(
    COALESCE(
      NULLIF(ce.cogs_standard, 0), NULLIF(sp.cogs_standard, 0),
      CASE WHEN COALESCE(ce.cogs_standard,0)+COALESCE(ce.cogs_freight,0)+COALESCE(ce.cogs_demurrage,0)+COALESCE(ce.cogs_quality,0)+COALESCE(ce.cogs_other,0) = 0
        AND COALESCE(sp.cogs_standard,0)+COALESCE(sp.cogs_freight,0)+COALESCE(sp.cogs_demurrage,0)+COALESCE(sp.cogs_quality,0)+COALESCE(sp.cogs_other,0) = 0
        THEN COALESCE(ce.unit_cogs, sp.unit_cogs, 0) ELSE 0 END, 0)
    + COALESCE(NULLIF(ce.cogs_demurrage, 0), NULLIF(sp.cogs_demurrage, 0), 0)
    + COALESCE(NULLIF(ce.cogs_quality,   0), NULLIF(sp.cogs_quality,   0), 0)
    + COALESCE(NULLIF(ce.cogs_other,     0), NULLIF(sp.cogs_other,     0), 0)
  )`;
  const cogsFreightExpr = `COALESCE(NULLIF(ce.cogs_freight, 0), NULLIF(sp.cogs_freight, 0), 0)`;
  const cogsLateral = (dateCol) => `
    LEFT JOIN LATERAL (
      SELECT
        ce0.cogs_standard  * COALESCE(fx.rate, 1) AS cogs_standard,
        ce0.cogs_freight   * COALESCE(fx.rate, 1) AS cogs_freight,
        ce0.cogs_demurrage * COALESCE(fx.rate, 1) AS cogs_demurrage,
        ce0.cogs_quality   * COALESCE(fx.rate, 1) AS cogs_quality,
        ce0.cogs_other     * COALESCE(fx.rate, 1) AS cogs_other,
        ce0.unit_cogs      * COALESCE(fx.rate, 1) AS unit_cogs
      FROM cogs_entries ce0
      LEFT JOIN LATERAL (
        SELECT rate FROM exchange_rates
        WHERE base_currency = ce0.cogs_currency AND target_currency = 'GBP'
          AND date <= ${dateCol}
        ORDER BY date DESC LIMIT 1
      ) fx ON ce0.cogs_currency IS DISTINCT FROM 'GBP'
      WHERE ce0.sku = ${dateCol === 'ao.order_date::date' ? 'aol.sku' : 'sol.sku'}
        AND ce0.effective_from <= ${dateCol}
        AND (ce0.effective_to IS NULL OR ce0.effective_to >= ${dateCol})
      ORDER BY ce0.effective_from DESC LIMIT 1
    ) ce ON true`;

  // Amazon: orders in period, plus refunds landing in period (joined back to the
  // original order for its country, so refunds land in the same bucket as the sale).
  const amazonSql = `
    amazon_sales AS (
      SELECT
        COALESCE(ao.shipping_country, 'Unknown') AS country,
        aol.sku,
        -- sku_parameters.product_name is never populated on this account (see other
        -- COALESCE(sp.product_name, aol.title, ...) call sites) — the Amazon listing
        -- title from the order line itself is the only real source of a display name.
        MAX(aol.title) AS product_title,
        -- Revenue is NEVER zeroed for a vine line (see comment above) — only units,
        -- COGS and fees below are.
        SUM(${zeroIfVine('aol.quantity')})::int AS units,
        SUM((((COALESCE(NULLIF(aol.unit_price,0), lp.last_price, 0) * aol.quantity) + COALESCE(aol.shipping_price,0))
             - COALESCE(aol.promotion_discount,0)) / vat_divisor(ao.shipping_country))::numeric AS net_before_refunds,
        -- Amazon "listing" fees (referral/commission + closing fees) kept separate from
        -- FBA fulfillment, since the margin-rate bridge decomposes them as separate drivers.
        SUM(${zeroIfVine(`(COALESCE(aol.fee_commission, 0) +
             COALESCE(aol.fee_fixed_closing, 0) + COALESCE(aol.fee_variable_closing, 0) +
             COALESCE(aol.fee_digital_services, 0) + COALESCE(aol.fee_giftwrap_chargeback, 0) +
             COALESCE(aol.fee_shipping_chargeback, 0))`)} / vat_divisor_seller())::numeric AS fee_amz,
        SUM(${zeroIfVine('COALESCE(aol.fee_fba_fulfillment, 0)')} / vat_divisor_seller())::numeric AS fee_fba,
        SUM(${zeroIfVine(`aol.quantity * ${cogsStdExpr}`)})::numeric AS cogs_std,
        SUM(${zeroIfVine(`aol.quantity * ${cogsFreightExpr}`)})::numeric AS cogs_freight
      FROM amazon_order_lines aol
      JOIN amazon_orders ao ON ao.amazon_order_id = aol.amazon_order_id
      LEFT JOIN v_sku_last_price lp ON lp.sku = aol.sku
      LEFT JOIN sku_parameters sp ON sp.sku = aol.sku
      ${cogsLateral('ao.order_date::date')}
      ${vineJoin}
      WHERE ao.order_date::date BETWEEN $1 AND $2 AND ao.status != 'Canceled'
      GROUP BY 1, 2
    ),
    amazon_refunds AS (
      SELECT
        COALESCE(ao.shipping_country, 'Unknown') AS country,
        olr.sku,
        SUM(COALESCE(olr.quantity_refunded, 0))::int AS units_refunded,
        SUM(olr.amount_refunded / vat_divisor(ao.shipping_country))::numeric AS refunded,
        SUM((CASE WHEN olr.fee_commission_refunded > 0 THEN olr.fee_commission_refunded
              ELSE COALESCE(aol.fee_commission / NULLIF(aol.quantity, 0), 0) * olr.quantity_refunded END)
            / vat_divisor_seller())::numeric AS fee_commission_refunded,
        SUM((CASE WHEN olr.fee_refund_admin > 0 THEN olr.fee_refund_admin
              ELSE COALESCE(aol.fee_commission / NULLIF(aol.quantity, 0), 0) * olr.quantity_refunded * 0.2 END)
            / vat_divisor_seller())::numeric AS fee_refund_admin,
        -- Matches /api/pnl and /api/product-breakdown's refund-fee CTEs exactly - a
        -- credit netted against fee_amz below, same reasoning as fee_commission_refunded.
        SUM((CASE WHEN olr.fee_digital_services_refunded > 0 THEN olr.fee_digital_services_refunded
              ELSE COALESCE(aol.fee_digital_services / NULLIF(aol.quantity, 0), 0) * olr.quantity_refunded END)
            / vat_divisor_seller())::numeric AS fee_digital_services_refunded
      FROM amazon_order_line_refunds olr
      LEFT JOIN amazon_order_lines aol ON aol.amazon_order_id = olr.amazon_order_id AND aol.sku = olr.sku
      LEFT JOIN amazon_orders ao ON ao.amazon_order_id = olr.amazon_order_id
      WHERE olr.sku IS NOT NULL AND olr.refund_date::date BETWEEN $1 AND $2
      GROUP BY 1, 2
    )`;

  const shopifySql = `
    shopify_sales AS (
      SELECT
        COALESCE(so.shipping_country, 'Unknown') AS country,
        sol.sku,
        MAX(sol.product_title) AS product_title,
        SUM(sol.quantity)::int AS units,
        SUM(((sol.unit_price - COALESCE(sol.discount_per_unit,0)) * sol.quantity) / vat_divisor(so.shipping_country))::numeric AS net_before_refunds,
        0::numeric AS fee_amz,
        0::numeric AS fee_fba,
        SUM(sol.quantity * ${cogsStdExpr})::numeric AS cogs_std,
        SUM(sol.quantity * ${cogsFreightExpr})::numeric AS cogs_freight
      FROM shopify_order_lines sol
      LEFT JOIN shopify_orders so ON so.shopify_order_id = sol.shopify_order_id
      LEFT JOIN sku_parameters sp ON sp.sku = sol.sku
      ${cogsLateral('sol.order_date::date')}
      WHERE sol.order_date::date BETWEEN $1 AND $2
      GROUP BY 1, 2
    ),
    shopify_refunds AS (
      SELECT
        COALESCE(so.shipping_country, 'Unknown') AS country,
        sol.sku,
        -- Shopify has no per-line refunded QUANTITY anywhere in this schema (only a
        -- refund AMOUNT per transaction) — left at 0 rather than guessing, so net units
        -- below is exact for Amazon and simply un-netted (matches today's behaviour)
        -- for Shopify, instead of quietly feeding a fabricated count into price math.
        0::int AS units_refunded,
        SUM((st.amount * (sol.line_gross / NULLIF(order_totals.order_gross, 0))) / vat_divisor(so.shipping_country))::numeric AS refunded,
        0::numeric AS fee_commission_refunded,
        0::numeric AS fee_refund_admin,
        0::numeric AS fee_digital_services_refunded
      FROM shopify_transactions st
      JOIN shopify_order_lines sol ON sol.shopify_order_id = st.shopify_order_id
      LEFT JOIN shopify_orders so ON so.shopify_order_id = st.shopify_order_id
      JOIN (
        SELECT shopify_order_id, SUM(line_gross) AS order_gross
        FROM shopify_order_lines GROUP BY shopify_order_id
      ) order_totals ON order_totals.shopify_order_id = st.shopify_order_id
      WHERE st.kind = 'refund' AND st.status = 'success' AND st.transaction_date::date BETWEEN $1 AND $2
      GROUP BY 1, 2
    )`;

  // COGS credit-back for genuine physical returns (Amazon/FBA only) - identical logic and
  // date-attribution convention to /api/pnl's returnsCogsResult and /api/product-breakdown's
  // returns_by_sku (see either for the reasoning), just split into std/freight buckets here
  // (rather than one lump "returned" figure) to match how the sales side already separates
  // them for the margin-rate bridge's Std COGS vs Freight drivers, and grouped by country too
  // since PVM's grain is (country, sku) not just sku. A refund alone does NOT credit COGS -
  // only a matching row in amazon_customer_returns (a physical unit actually came back) does.
  // Non-sellable-disposition slice of the same credit-back, reported separately
  // (cogs_std_scrapped) — see isScrapDisposition in /api/pnl's computePnl for the same
  // convention. Additive, not a replacement: cogs_std_returned above still credits every
  // matched return regardless of disposition, so the existing Std COGS driver is
  // unchanged; Scrap is a brand new driver surfacing what used to net invisibly to zero.
  const isScrapDisposition = `acr.disposition IS NOT NULL AND UPPER(acr.disposition) != 'SELLABLE'`;
  const returnsCogsSql = channel !== 'shopify' ? `
    amazon_returns_cogs AS (
      SELECT
        COALESCE(ao.shipping_country, 'Unknown') AS country,
        acr.sku,
        SUM(acr.quantity * ${cogsStdExpr})::numeric AS cogs_std_returned,
        SUM(acr.quantity * ${cogsFreightExpr})::numeric AS cogs_freight_returned,
        SUM(CASE WHEN ${isScrapDisposition} THEN acr.quantity * ${cogsStdExpr} ELSE 0 END)::numeric AS cogs_std_scrapped
      FROM amazon_customer_returns acr
      JOIN amazon_orders ao ON ao.amazon_order_id = acr.amazon_order_id
      LEFT JOIN sku_parameters sp ON sp.sku = acr.sku
      LEFT JOIN LATERAL (
        SELECT olr.refund_date FROM amazon_order_line_refunds olr
        WHERE olr.amazon_order_id = acr.amazon_order_id AND olr.sku = acr.sku
        ORDER BY ABS(EXTRACT(EPOCH FROM (olr.refund_date - acr.return_date::timestamptz))) ASC
        LIMIT 1
      ) rf ON true
      LEFT JOIN LATERAL (
        SELECT
          ce0.cogs_standard  * COALESCE(fx.rate, 1) AS cogs_standard,
          ce0.cogs_freight   * COALESCE(fx.rate, 1) AS cogs_freight,
          ce0.cogs_demurrage * COALESCE(fx.rate, 1) AS cogs_demurrage,
          ce0.cogs_quality   * COALESCE(fx.rate, 1) AS cogs_quality,
          ce0.cogs_other     * COALESCE(fx.rate, 1) AS cogs_other,
          ce0.unit_cogs      * COALESCE(fx.rate, 1) AS unit_cogs
        FROM cogs_entries ce0
        LEFT JOIN LATERAL (
          SELECT rate FROM exchange_rates
          WHERE base_currency = ce0.cogs_currency AND target_currency = 'GBP'
            AND date <= ao.order_date::date
          ORDER BY date DESC LIMIT 1
        ) fx ON ce0.cogs_currency IS DISTINCT FROM 'GBP'
        WHERE ce0.sku = acr.sku
          AND ce0.effective_from <= ao.order_date::date
          AND (ce0.effective_to IS NULL OR ce0.effective_to >= ao.order_date::date)
        ORDER BY ce0.effective_from DESC LIMIT 1
      ) ce ON true
      WHERE COALESCE(rf.refund_date::date, acr.return_date) BETWEEN $1 AND $2
      GROUP BY 1, 2
    )` : '';

  // MCF (Multi-Channel Fulfillment) fees - Amazon charges the account to fulfil a Shopify
  // order out of FBA inventory. Matches /api/pnl's mcfByPeriod, but amazon_mcf_fees is only
  // keyed by shopify_order_id (no per-SKU breakdown - MCF is a per-fulfillment-order charge,
  // not itemized), so it's prorated across that order's lines by revenue share, same pattern
  // shopify_refunds above already uses to prorate a Shopify refund transaction across lines.
  const mcfSql = channel !== 'amazon' ? `
    shopify_mcf AS (
      SELECT
        COALESCE(so.shipping_country, 'Unknown') AS country,
        sol.sku,
        SUM((mf.fee_amount * (sol.line_gross / NULLIF(order_totals.order_gross, 0))) / vat_divisor_seller())::numeric AS mcf_fee
      FROM amazon_mcf_fees mf
      JOIN shopify_order_lines sol ON sol.shopify_order_id = mf.shopify_order_id
      LEFT JOIN shopify_orders so ON so.shopify_order_id = mf.shopify_order_id
      JOIN (
        SELECT shopify_order_id, SUM(line_gross) AS order_gross
        FROM shopify_order_lines GROUP BY shopify_order_id
      ) order_totals ON order_totals.shopify_order_id = sol.shopify_order_id
      WHERE mf.fee_date::date BETWEEN $1 AND $2
      GROUP BY 1, 2
    )` : '';

  // Destruction/removal fees — Amazon's charge for disposing of FBA inventory (synced via
  // amazon-spapi-proxy's amazon_removal_fees, see runSyncFinances' RemovalShipmentEventList
  // handling). No country on the source table (a removal isn't tied to a destination country
  // the way a sale/return is), so this joins on SKU only and lands under country 'Unknown' —
  // same fallback already used elsewhere for missing shipping_country. fee_amount is stored
  // negative (a cost) at sync time; flipped positive here to match fee_amz/fee_fba's
  // positive-magnitude convention.
  const destructionSql = channel !== 'shopify' ? `
    amazon_destruction_fees AS (
      SELECT 'Unknown' AS country, sku, -SUM(fee_amount / vat_divisor_seller())::numeric AS destruction_fee
      FROM amazon_removal_fees WHERE fee_date::date BETWEEN $1 AND $2
      GROUP BY sku
    )` : '';

  // Which channel CTEs feed the union — 'all' stacks both.
  const parts = [];
  if (channel !== 'shopify') parts.push(amazonSql);
  if (channel !== 'amazon') parts.push(shopifySql);
  if (returnsCogsSql) parts.push(returnsCogsSql);
  if (mcfSql) parts.push(mcfSql);
  if (destructionSql) parts.push(destructionSql);
  const salesUnion = [
    channel !== 'shopify' ? 'SELECT country, sku, product_title, units, net_before_refunds, fee_amz, fee_fba, cogs_std, cogs_freight FROM amazon_sales' : null,
    channel !== 'amazon' ? 'SELECT country, sku, product_title, units, net_before_refunds, fee_amz, fee_fba, cogs_std, cogs_freight FROM shopify_sales' : null,
  ].filter(Boolean).join(' UNION ALL ');
  const refundUnion = [
    channel !== 'shopify' ? 'SELECT country, sku, units_refunded, refunded, fee_commission_refunded, fee_refund_admin, fee_digital_services_refunded FROM amazon_refunds' : null,
    channel !== 'amazon' ? 'SELECT country, sku, units_refunded, refunded, fee_commission_refunded, fee_refund_admin, fee_digital_services_refunded FROM shopify_refunds' : null,
  ].filter(Boolean).join(' UNION ALL ');

  // Returns-COGS and MCF join in as their own FULL OUTER JOINs (not a plain LEFT JOIN off
  // sales) so a SKU with a return or MCF fee landing this period but no sale/refund in this
  // exact window still surfaces as its own row, instead of being silently dropped - same
  // reasoning /api/product-breakdown's vine_by_sku join uses. Built up incrementally since
  // rc/mcf are each only included when their channel is in scope.
  const joinLines = ['FROM sales s', 'FULL OUTER JOIN refunds r ON r.country = s.country AND r.sku = s.sku'];
  const countryParts = ['s.country', 'r.country'];
  const skuParts = ['s.sku', 'r.sku'];
  if (channel !== 'shopify') {
    joinLines.push(`FULL OUTER JOIN amazon_returns_cogs rc ON rc.country = COALESCE(${countryParts.join(', ')}) AND rc.sku = COALESCE(${skuParts.join(', ')})`);
    countryParts.push('rc.country'); skuParts.push('rc.sku');
  }
  if (channel !== 'amazon') {
    joinLines.push(`FULL OUTER JOIN shopify_mcf mcf ON mcf.country = COALESCE(${countryParts.join(', ')}) AND mcf.sku = COALESCE(${skuParts.join(', ')})`);
    countryParts.push('mcf.country'); skuParts.push('mcf.sku');
  }
  if (channel !== 'shopify') {
    joinLines.push(`FULL OUTER JOIN amazon_destruction_fees adf ON adf.country = COALESCE(${countryParts.join(', ')}) AND adf.sku = COALESCE(${skuParts.join(', ')})`);
    countryParts.push('adf.country'); skuParts.push('adf.sku');
  }
  const countryExpr = `COALESCE(${countryParts.join(', ')})`;
  const skuExpr = `COALESCE(${skuParts.join(', ')})`;
  joinLines.push(`LEFT JOIN sku_parameters sp ON sp.sku = ${skuExpr}`);
  const cogsStdReturnedExpr = channel !== 'shopify' ? 'COALESCE(rc.cogs_std_returned, 0)' : '0';
  const cogsFreightReturnedExpr = channel !== 'shopify' ? 'COALESCE(rc.cogs_freight_returned, 0)' : '0';
  const cogsStdScrappedExpr = channel !== 'shopify' ? 'COALESCE(rc.cogs_std_scrapped, 0)' : '0';
  const mcfFeeExpr = channel !== 'amazon' ? 'COALESCE(mcf.mcf_fee, 0)' : '0';
  const destructionFeeExpr = channel !== 'shopify' ? 'COALESCE(adf.destruction_fee, 0)' : '0';

  const result = await pool.query(`
    WITH ${parts.join(',\n')},
    sales AS (
      SELECT country, sku, MAX(product_title) AS product_title, SUM(units)::int AS units,
             SUM(net_before_refunds)::numeric AS net_before_refunds,
             SUM(fee_amz)::numeric AS fee_amz, SUM(fee_fba)::numeric AS fee_fba,
             SUM(cogs_std)::numeric AS cogs_std, SUM(cogs_freight)::numeric AS cogs_freight
      FROM (${salesUnion}) s GROUP BY 1, 2
    ),
    refunds AS (
      SELECT country, sku, SUM(units_refunded)::int AS units_refunded, SUM(refunded)::numeric AS refunded,
             SUM(fee_commission_refunded)::numeric AS fee_commission_refunded,
             SUM(fee_refund_admin)::numeric AS fee_refund_admin,
             SUM(fee_digital_services_refunded)::numeric AS fee_digital_services_refunded
      FROM (${refundUnion}) r GROUP BY 1, 2
    )
    SELECT
      ${countryExpr} AS country,
      ${skuExpr} AS sku,
      sp.asin,
      sp.parent_asin,
      sp.brand,
      COALESCE(sp.product_name, s.product_title) AS product_name,
      sp.image_url,
      -- NET of returned units (Amazon: exact, from quantity_refunded; Shopify: not
      -- netted, see shopify_refunds above) — a return is a genuinely lost unit, not
      -- just lost revenue, so PVM's Volume term should move with it instead of the
      -- whole swing landing in Price/Mix as it would off a gross unit count.
      (COALESCE(s.units, 0) - COALESCE(r.units_refunded, 0))::int AS units,
      -- Refunds deducted here, matching /api/product-breakdown's net_revenue.
      (COALESCE(s.net_before_refunds, 0) - COALESCE(r.refunded, 0))::numeric AS net_revenue,
      (COALESCE(s.cogs_std, 0) - ${cogsStdReturnedExpr})::numeric AS cogs_std,
      (COALESCE(s.cogs_freight, 0) - ${cogsFreightReturnedExpr})::numeric AS cogs_freight,
      -- Write-off for non-sellable-disposition returns — additive on top of cogs_std above
      -- (which keeps crediting every return the same as before), not carved out of it. See
      -- isScrapDisposition / amazon_returns_cogs above.
      (${cogsStdScrappedExpr})::numeric AS scrap,
      (COALESCE(s.cogs_std, 0) + COALESCE(s.cogs_freight, 0) - ${cogsStdReturnedExpr} - ${cogsFreightReturnedExpr} + ${cogsStdScrappedExpr})::numeric AS cogs,
      -- Commission/digital-services refunds are credits (subtracted); the admin fee refunds
      -- charge is added on top; FBA fulfillment fees aren't refunded.
      (COALESCE(s.fee_amz, 0) - COALESCE(r.fee_commission_refunded, 0) + COALESCE(r.fee_refund_admin, 0) - COALESCE(r.fee_digital_services_refunded, 0))::numeric AS fee_amz,
      (COALESCE(s.fee_fba, 0) + ${mcfFeeExpr})::numeric AS fee_fba,
      -- Amazon's fee for disposing of (not selling) FBA inventory — see amazon_destruction_fees above.
      (${destructionFeeExpr})::numeric AS fee_destruction,
      (COALESCE(s.fee_amz, 0) + COALESCE(s.fee_fba, 0) + ${mcfFeeExpr} + ${destructionFeeExpr} - COALESCE(r.fee_commission_refunded, 0) + COALESCE(r.fee_refund_admin, 0) - COALESCE(r.fee_digital_services_refunded, 0))::numeric AS fees
    ${joinLines.join('\n    ')}
  `, [dateFrom, dateTo]);
  return result.rows;
}

// Core PVM computation, factored out of the /api/pvm route below so the P&L Variance board
// (/api/pnl-variance) can call it directly to source its Gross Margin % insight — the
// top-level `margin_pct_bridge` returned here is already the whole-selection aggregate
// (every member summed), so an unfiltered call gives the exact business-wide Price/Std
// COGS/Freight/Amazon Fees/FBA Fees/Mix decomposition without needing the per-member list.
async function computePvm({
  s1_from, s1_to, s2_from, s2_to,
  metric = 'revenue', level = 'asin', channel = 'all',
  country, brand, asin, sku, exclude_vine,
}) {
  const excludeVine = exclude_vine === 'true' || exclude_vine === '1';
  // Each of country/brand/asin/sku accepts a comma-separated list — the breakdown
  // table supports ctrl/cmd-click multi-select on top of the single-value dropdowns.
  const listOf = (v) => (v ? String(v).split(',').map(s => s.trim()).filter(Boolean) : null);
  const countryList = listOf(country);
  const brandList = listOf(brand);
  const asinList = listOf(asin);
  const skuList = listOf(sku);
  const validLevels = ['country', 'brand', 'asin'];
  const groupLevel = validLevels.includes(level) ? level : 'asin';
  const isMargin = metric === 'margin';

  {
    const [rows1, rows2] = await Promise.all([
      pvmBaseRows(s1_from, s1_to, channel, excludeVine),
      pvmBaseRows(s2_from, s2_to, channel, excludeVine),
    ]);

    // Each scenario is converted at its OWN period-average rate, so the bridge compares
    // each period at the rate that actually applied to it rather than restating history.
    const reportingCurrency = await getReportingCurrency();
    const [fx1, fx2] = await Promise.all([
      getPeriodRate('GBP', reportingCurrency, s1_from, s1_to),
      getPeriodRate('GBP', reportingCurrency, s2_from, s2_to),
    ]);

    // Filter options come from the UNFILTERED union of both periods, so narrowing one
    // dimension never empties the dropdowns for the others.
    const allRows = [...rows1, ...rows2];
    const uniqSorted = (vals) => [...new Set(vals.filter(Boolean))].sort();
    const options = {
      countries: uniqSorted(allRows.map(r => r.country)),
      brands:    uniqSorted(allRows.map(r => r.brand)),
      asins:     uniqSorted(allRows.map(r => r.asin)),
    };

    // asin/sku are OR'd together, not ANDed: sku is the fallback dimension for asin-level
    // clicks on members with no real ASIN (e.g. a Shopify-only SKU), so a multi-select
    // spanning both real-ASIN and ASIN-less rows must match either, not require both.
    const asinOrSkuMatches = (r) => {
      if (!asinList && !skuList) return true;
      return (!!asinList && asinList.includes(r.asin)) || (!!skuList && skuList.includes(r.sku));
    };
    const matchesFilters = (r) =>
      (!countryList || countryList.includes(r.country)) &&
      (!brandList   || brandList.includes(r.brand)) &&
      asinOrSkuMatches(r);

    const keyOf = (r) => {
      if (groupLevel === 'country') return r.country || 'Unknown';
      if (groupLevel === 'brand')   return r.brand || 'Unassigned';
      return r.asin || r.sku || 'Unknown';
    };
    const labelOf = (r) => {
      if (groupLevel === 'country') return r.country || 'Unknown';
      if (groupLevel === 'brand')   return r.brand || 'Unassigned';
      return r.product_name || r.asin || r.sku;
    };

    // value = the metric being bridged; volume = units sold.
    const valueOf = (r, fx) => {
      const netRevenue = parseFloat(r.net_revenue || 0) * fx;
      if (!isMargin) return netRevenue;
      return netRevenue - (parseFloat(r.cogs || 0) * fx) - (parseFloat(r.fees || 0) * fx);
    };
    // revenue is tracked unconditionally (not just when metric=revenue) — the margin-%
    // bridge below needs both revenue AND profit per member regardless of which one the
    // £ bridge above happens to be showing, since a margin RATE is profit ÷ revenue.
    const revenueOf = (r, fx) => parseFloat(r.net_revenue || 0) * fx;
    // Granular cost drivers, tracked unconditionally alongside revenue — only consumed
    // by the margin-rate sub-bridge below (Price/Std COGS/Scrap/Freight/Amazon fees/FBA
    // fees/Destruction fees), but cheap enough to accumulate regardless of metric/marginView.
    const cogsStdOf     = (r, fx) => parseFloat(r.cogs_std || 0) * fx;
    const scrapOf        = (r, fx) => parseFloat(r.scrap || 0) * fx;
    const cogsFreightOf = (r, fx) => parseFloat(r.cogs_freight || 0) * fx;
    const feeAmzOf       = (r, fx) => parseFloat(r.fee_amz || 0) * fx;
    const feeFbaOf       = (r, fx) => parseFloat(r.fee_fba || 0) * fx;
    const feeDestructionOf = (r, fx) => parseFloat(r.fee_destruction || 0) * fx;

    const accumulate = (rows, fx) => {
      const acc = new Map();
      for (const r of rows) {
        if (!matchesFilters(r)) continue;
        const key = keyOf(r);
        // asin/sku/product_name/image_url are carried through purely for display (the
        // product image/SKU/ASIN cell at ASIN level) — they don't feed the price/volume
        // math below, so at country/brand level they're just whichever row seeded the key.
        if (!acc.has(key)) {
          acc.set(key, {
            key, label: labelOf(r), asin: r.asin, parent_asin: r.parent_asin, sku: r.sku,
            product_name: r.product_name, image_url: r.image_url, value: 0, units: 0, revenue: 0,
            cogs_std: 0, scrap: 0, cogs_freight: 0, fee_amz: 0, fee_fba: 0, fee_destruction: 0,
          });
        }
        const m = acc.get(key);
        m.value += valueOf(r, fx);
        m.units += parseInt(r.units || 0, 10);
        m.revenue += revenueOf(r, fx);
        m.cogs_std += cogsStdOf(r, fx);
        m.scrap += scrapOf(r, fx);
        m.cogs_freight += cogsFreightOf(r, fx);
        m.fee_amz += feeAmzOf(r, fx);
        m.fee_fba += feeFbaOf(r, fx);
        m.fee_destruction += feeDestructionOf(r, fx);
      }
      return acc;
    };

    const acc1 = accumulate(rows1, fx1);
    const acc2 = accumulate(rows2, fx2);

    const memberKeys = [...new Set([...acc1.keys(), ...acc2.keys()])];

    // Blended scenario-1 price across the whole selection — the reference the volume
    // term is priced at, and the yardstick each member's mix is measured against.
    const sumOver = (acc, f) => [...acc.values()].reduce((t, m) => t + f(m), 0);
    const s1Value = sumOver(acc1, m => m.value);
    const s1Units = sumOver(acc1, m => m.units);
    const s2Value = sumOver(acc2, m => m.value);
    const s2Units = sumOver(acc2, m => m.units);
    const avg1 = s1Units > 0 ? s1Value / s1Units : 0;
    const avg2 = s2Units > 0 ? s2Value / s2Units : 0;

    // Per-member bridge. Volume is priced at the blended avg1 (not the member's own
    // price) so that what the member's own price premium/discount contributes lands
    // in mix instead of being absorbed into volume — and so members sum to the totals.
    const zeroAcc = { value: 0, units: 0, revenue: 0, cogs_std: 0, scrap: 0, cogs_freight: 0, fee_amz: 0, fee_fba: 0, fee_destruction: 0 };
    const profitOf = (m) => m.revenue - m.cogs_std - m.scrap - m.cogs_freight - m.fee_amz - m.fee_fba - m.fee_destruction;
    const members = memberKeys.map(key => {
      const a = acc1.get(key) || zeroAcc;
      const b = acc2.get(key) || zeroAcc;
      const meta = acc2.get(key) || acc1.get(key);
      const p1 = a.units > 0 ? a.value / a.units : 0;
      const p2 = b.units > 0 ? b.value / b.units : 0;
      const delta  = b.value - a.value;
      // A member missing from either scenario (newly listed, delisted, or simply not sold
      // in that period) has no price to compare against — its entire movement is new/lost
      // volume, not a price or mix story. Forcing volume = delta (and price/mix = 0) here
      // is required, not just price = 0: leaving volume as (Δunits × blended avg1) would
      // otherwise dump the gap between that and delta into mix, even though there's no
      // second data point for this member to actually be "mixing" against.
      const bothPresent = a.units > 0 && b.units > 0;
      const price  = bothPresent ? (p2 - p1) * b.units : 0;
      const volume = bothPresent ? (b.units - a.units) * avg1 : delta;

      // ─── £ cost-driver breakdown of Price — Margin £ mode only ────────────────────
      // Only meaningful when the bridge's own "value" is margin/unit (isMargin) — in
      // Revenue mode 'price' already IS the ASP move outright, there's no COGS/fees
      // underneath it to break out. Same one-driver-at-a-time walk as the margin-RATE
      // bridge's price_effect/cogs_effect/etc below, just left in £ (no ÷price×100 to
      // convert to a rate) and NOT revenue-share weighted — a plain per-member £ figure,
      // consistent with how 'price'/'volume' above are already unweighted.
      // Exact sub-split of 'price': asp+cogs+scrap+freight+amzFee+fbaFee+destructionFee
      // telescopes to it.
      let priceAsp = price, priceCogs = 0, priceScrap = 0, priceFreight = 0, priceAmzFee = 0, priceFbaFee = 0, priceDestruction = 0;
      if (isMargin && bothPresent) {
        // ASP (revenue/unit) — NOT p1/p2, which are already margin/unit (net of cost) in
        // this mode. The walk needs the gross selling price to subtract costs FROM.
        const asp1 = a.revenue / a.units, asp2 = b.revenue / b.units;
        const c1_1 = a.cogs_std / a.units,     c1_2 = b.cogs_std / b.units;
        const c2_1 = a.scrap / a.units,        c2_2 = b.scrap / b.units;
        const c3_1 = a.cogs_freight / a.units, c3_2 = b.cogs_freight / b.units;
        const c4_1 = a.fee_amz / a.units,      c4_2 = b.fee_amz / b.units;
        const c5_1 = a.fee_fba / a.units,      c5_2 = b.fee_fba / b.units;
        const c6_1 = a.fee_destruction / a.units, c6_2 = b.fee_destruction / b.units;
        const marginPerUnitAt = (price, c1, c2, c3, c4, c5, c6) => price - c1 - c2 - c3 - c4 - c5 - c6;

        const m1 = marginPerUnitAt(asp2, c1_1, c2_1, c3_1, c4_1, c5_1, c6_1);
        const m2 = marginPerUnitAt(asp2, c1_2, c2_1, c3_1, c4_1, c5_1, c6_1);
        const m3 = marginPerUnitAt(asp2, c1_2, c2_2, c3_1, c4_1, c5_1, c6_1);
        const m4 = marginPerUnitAt(asp2, c1_2, c2_2, c3_2, c4_1, c5_1, c6_1);
        const m5 = marginPerUnitAt(asp2, c1_2, c2_2, c3_2, c4_2, c5_1, c6_1);
        const m6 = marginPerUnitAt(asp2, c1_2, c2_2, c3_2, c4_2, c5_2, c6_1);
        const m7 = marginPerUnitAt(asp2, c1_2, c2_2, c3_2, c4_2, c5_2, c6_2); // = p2

        priceAsp         = (m1 - p1)  * b.units;
        priceCogs        = (m2 - m1)  * b.units;
        priceScrap       = (m3 - m2)  * b.units;
        priceFreight     = (m4 - m3)  * b.units;
        priceAmzFee      = (m5 - m4)  * b.units;
        priceFbaFee      = (m6 - m5)  * b.units;
        priceDestruction = (m7 - m6)  * b.units;
      }

      return {
        key, label: meta.label, asin: meta.asin, parent_asin: meta.parent_asin, sku: meta.sku,
        product_name: meta.product_name, image_url: meta.image_url,
        s1_value: a.value, s1_units: a.units, s1_price: p1,
        s2_value: b.value, s2_units: b.units, s2_price: p2,
        // Raw revenue/profit are returned in EVERY metric mode (s1_value/s2_value hold
        // whichever one the active bridge is built on) so the client can show a margin %
        // alongside the £ bridge, and can re-derive it for a parent-ASIN group — a rate
        // is profit ÷ revenue, so it can't be averaged from the child rows' own rates.
        s1_revenue: a.revenue, s1_profit: profitOf(a),
        s2_revenue: b.revenue, s2_profit: profitOf(b),
        price, volume,
        // £ sub-split of price — Margin £ mode only, see derivation above.
        price_asp: priceAsp, price_cogs: priceCogs, price_scrap: priceScrap, price_freight: priceFreight,
        price_amz_fee: priceAmzFee, price_fba_fee: priceFbaFee, price_destruction: priceDestruction,
        mix: delta - price - volume,
        delta,
      };
    }).sort((x, y) => Math.abs(y.delta) - Math.abs(x.delta));

    const sum = (arr, f) => arr.reduce((t, x) => t + f(x), 0);
    const totalDelta      = s2Value - s1Value;
    const priceEffect     = sum(members, m => m.price);
    const volumeEffect    = sum(members, m => m.volume);
    const mixEffect       = totalDelta - priceEffect - volumeEffect;
    // Exact sub-split of priceEffect by cost driver — Margin £ mode only (see per-member
    // derivation above); in Revenue mode price_asp === price and the other six are 0.
    const priceAspEffect     = sum(members, m => m.price_asp);
    const priceCogsEffect    = sum(members, m => m.price_cogs);
    const priceScrapEffect   = sum(members, m => m.price_scrap);
    const priceFreightEffect = sum(members, m => m.price_freight);
    const priceAmzFeeEffect  = sum(members, m => m.price_amz_fee);
    const priceFbaFeeEffect  = sum(members, m => m.price_fba_fee);
    const priceDestructionEffect = sum(members, m => m.price_destruction);

    // ─── Margin-rate (percentage-point) bridge — Margin mode only ──────────────────
    // A margin RATE (profit ÷ revenue) is a ratio, not an additive £ amount, so it can't
    // be decomposed with the same Price/Volume/Mix formulas above (there's no "volume"
    // term — a ratio is unchanged by uniformly scaling volume). The standard weighted-
    // average decomposition instead has two terms:
    //
    //   Rate = Σ over members of s1RevShareₘ × (rate2ₘ − rate1ₘ)   ← existing revenue
    //          mix held at its scenario-1 shares; only each member's OWN rate moves
    //   Mix  = totalRateDelta − Rate                                (balancing figure)
    //
    // Mix here absorbs both the pure revenue-mix shift (selling more/less of a given
    // member) AND the interaction between a member's rate and share moving together —
    // same "whatever Rate didn't explain" convention as Mix in the £ bridge above.
    // A member missing revenue in either scenario has no rate to compare (mirrors the
    // £ bridge's bothPresent guard): its entire contribution to the rate delta is
    // priced as Mix (its revenue share simply appeared/disappeared), not a Rate move.
    let marginPctBridge = null;
    if (isMargin) {
      const s1Revenue = sumOver(acc1, m => m.revenue);
      const s2Revenue = sumOver(acc2, m => m.revenue);
      const s1MarginPct = s1Revenue !== 0 ? (s1Value / s1Revenue) * 100 : 0;
      const s2MarginPct = s2Revenue !== 0 ? (s2Value / s2Revenue) * 100 : 0;

      const pctByKey = new Map();
      for (const key of memberKeys) {
        const a = acc1.get(key) || zeroAcc;
        const b = acc2.get(key) || zeroAcc;
        const rev1 = a.revenue, rev2 = b.revenue;
        const rate1 = rev1 !== 0 ? (a.value / rev1) * 100 : 0;
        const rate2 = rev2 !== 0 ? (b.value / rev2) * 100 : 0;
        const w1 = s1Revenue !== 0 ? rev1 / s1Revenue : 0;
        const w2 = s2Revenue !== 0 ? rev2 / s2Revenue : 0;
        const deltaContribution = (w2 * rate2) - (w1 * rate1);
        // Needs BOTH nonzero revenue (to have a rate at all) AND nonzero units in both
        // periods (to have a per-unit price/cost basis for the driver breakdown below) -
        // a member can have the former without the latter (e.g. a SKU whose entire volume
        // for a period was excluded via the Vine toggle: pvmBaseRows deliberately leaves
        // its revenue untouched but zeroes its units/COGS/fees), and that mismatch used to
        // let `rateEffect` come out nonzero while the five named drivers stayed stuck at
        // zero for that same member - the gap between them silently vanished instead of
        // landing in Mix, which is exactly why the displayed blocks stopped tying to the
        // scenario-to-scenario delta. Both gates now share this one definition so a member
        // is either fully decomposed (rate + all five drivers) or fully deferred to Mix -
        // never split between the two.
        const bothPresent = rev1 !== 0 && rev2 !== 0 && a.units > 0 && b.units > 0;
        const rateEffect = bothPresent ? w1 * (rate2 - rate1) : 0;

        // ─── Rate driver breakdown: Price / Std COGS / Scrap / Freight / Amazon fees /
        // FBA fees / Destruction fees ──
        // Walks rate1 → rate2 one driver at a time — but unlike the £ bridge above (where
        // being linear makes the walk order irrelevant), a RATE is cost ÷ price, so which
        // price the cost steps are measured against matters a lot. Cost drivers are walked
        // FIRST, all six measured against the fixed price1 denominator, so each one's
        // %-point effect is purely w1 × Δ(cost per unit) / price1 — a function of that
        // driver's own per-unit cost change only, never of what ASP did. A SKU whose unit
        // cost didn't move YoY gets exactly 0 here even if its price was slashed; the old
        // order re-priced every cost step against price2, so a lower ASP alone inflated
        // (cost ÷ revenue) and leaked into the cost buckets even with flat unit costs.
        // Price is walked LAST and picks up everything else: its own direct effect plus the
        // price/cost interaction a ratio produces when both move together — i.e. price
        // takes the full blow of any YoY ASP dilution instead of some of it being
        // misattributed to the cost drivers. The seven deltas still telescope exactly to
        // (rate2 − rate1), so Mix is unaffected by this reordering.
        // Members failing bothPresent get all-zero drivers — their whole rate delta
        // already isn't in Rate, it's in Mix.
        let priceDriver = 0, cogsDriver = 0, scrapDriver = 0, freightDriver = 0, amzFeeDriver = 0, fbaFeeDriver = 0, destructionDriver = 0;
        if (bothPresent) {
          const price1 = a.revenue / a.units, price2 = b.revenue / b.units;
          const c1_1 = a.cogs_std / a.units,     c1_2 = b.cogs_std / b.units;
          const c2_1 = a.scrap / a.units,        c2_2 = b.scrap / b.units;
          const c3_1 = a.cogs_freight / a.units, c3_2 = b.cogs_freight / b.units;
          const c4_1 = a.fee_amz / a.units,      c4_2 = b.fee_amz / b.units;
          const c5_1 = a.fee_fba / a.units,      c5_2 = b.fee_fba / b.units;
          const c6_1 = a.fee_destruction / a.units, c6_2 = b.fee_destruction / b.units;
          const rateAt = (price, c1, c2, c3, c4, c5, c6) => (price - c1 - c2 - c3 - c4 - c5 - c6) / price * 100;

          const r0 = rateAt(price1, c1_1, c2_1, c3_1, c4_1, c5_1, c6_1); // = rate1
          const r1 = rateAt(price1, c1_2, c2_1, c3_1, c4_1, c5_1, c6_1); // Std COGS → period 2 (price still price1)
          const r2 = rateAt(price1, c1_2, c2_2, c3_1, c4_1, c5_1, c6_1); // Scrap → period 2
          const r3 = rateAt(price1, c1_2, c2_2, c3_2, c4_1, c5_1, c6_1); // Freight → period 2
          const r4 = rateAt(price1, c1_2, c2_2, c3_2, c4_2, c5_1, c6_1); // Amazon fees → period 2
          const r5 = rateAt(price1, c1_2, c2_2, c3_2, c4_2, c5_2, c6_1); // FBA fees → period 2
          const r6 = rateAt(price1, c1_2, c2_2, c3_2, c4_2, c5_2, c6_2); // Destruction fees → period 2 (all costs now at period-2 levels)
          const r7 = rateAt(price2, c1_2, c2_2, c3_2, c4_2, c5_2, c6_2); // Price → period 2 (= rate2)

          cogsDriver        = w1 * (r1 - r0);
          scrapDriver       = w1 * (r2 - r1);
          freightDriver     = w1 * (r3 - r2);
          amzFeeDriver      = w1 * (r4 - r3);
          fbaFeeDriver      = w1 * (r5 - r4);
          destructionDriver = w1 * (r6 - r5);
          priceDriver       = w1 * (r7 - r6);
        }

        pctByKey.set(key, {
          s1_margin_pct: rate1, s2_margin_pct: rate2,
          rate_effect: rateEffect,
          price_effect: priceDriver,
          cogs_effect: cogsDriver,
          scrap_effect: scrapDriver,
          freight_effect: freightDriver,
          amz_fee_effect: amzFeeDriver,
          fba_fee_effect: fbaFeeDriver,
          destruction_effect: destructionDriver,
          mix_effect_pct: deltaContribution - rateEffect,
          delta_pct: deltaContribution,
        });
      }
      // Merged onto the same member rows the £ bridge already returns, so the table
      // has one row per member regardless of which mode is active client-side.
      for (const m of members) Object.assign(m, pctByKey.get(m.key));

      const totalPctDelta = s2MarginPct - s1MarginPct;
      const pctRateEffect = sum(members, m => m.rate_effect);
      const pctMixEffect  = totalPctDelta - pctRateEffect;

      marginPctBridge = {
        scenario1_pct: s1MarginPct,
        scenario2_pct: s2MarginPct,
        rate_effect: pctRateEffect,
        // Sub-drivers of rate_effect — sum to it exactly (see per-member comment above).
        price_effect: sum(members, m => m.price_effect),
        cogs_effect: sum(members, m => m.cogs_effect),
        scrap_effect: sum(members, m => m.scrap_effect),
        freight_effect: sum(members, m => m.freight_effect),
        amz_fee_effect: sum(members, m => m.amz_fee_effect),
        fba_fee_effect: sum(members, m => m.fba_fee_effect),
        destruction_effect: sum(members, m => m.destruction_effect),
        mix_effect: pctMixEffect,
        total_delta_pct: totalPctDelta,
      };
    }

    return {
      metric: isMargin ? 'margin' : 'revenue',
      level: groupLevel,
      channel,
      exclude_vine: excludeVine,
      filters: { country: countryList, brand: brandList, asin: asinList, sku: skuList },
      options,
      currency_symbol: currencySymbol(reportingCurrency),
      scenario1: { from: s1_from, to: s1_to, value: s1Value, units: s1Units, avg_price: avg1 },
      scenario2: { from: s2_from, to: s2_to, value: s2Value, units: s2Units, avg_price: avg2 },
      bridge: {
        price: priceEffect, volume: volumeEffect, mix: mixEffect, total_delta: totalDelta,
        price_asp: priceAspEffect, price_cogs: priceCogsEffect, price_scrap: priceScrapEffect, price_freight: priceFreightEffect,
        price_amz_fee: priceAmzFeeEffect, price_fba_fee: priceFbaFeeEffect, price_destruction: priceDestructionEffect,
      },
      margin_pct_bridge: marginPctBridge,
      members,
    };
  }
}

app.get('/api/pvm', async (req, res) => {
  const { s1_from, s1_to, s2_from, s2_to } = req.query;
  if (!s1_from || !s1_to || !s2_from || !s2_to) {
    return res.status(400).json({ error: 's1_from, s1_to, s2_from and s2_to are required' });
  }
  try {
    res.json(await computePvm(req.query));
  } catch (err) { console.error(err); res.status(500).json({ error: err.message }); }
});

// ─── TEMPORARY diagnostic — refund-quantity vs matched-physical-return gap ──────────────
// Checks the hypothesis behind an apparent Std COGS dilution in PVM's margin-% bridge: PVM's
// `units` nets off ALL refunded quantity (amazon_order_line_refunds), but its Std COGS credit
// only nets off quantity Amazon's FBA Customer Returns report actually matches back to a
// physical return (amazon_customer_returns, nearest-in-time matched to a refund — the exact
// join pvmBaseRows' own amazon_returns_cogs CTE uses, copied here for an apples-to-apples
// comparison). A SKU with more refunds-without-a-matching-return in one period than the
// other gets an artificially inflated cogs_std/units ratio with no real per-unit cost change.
// Remove this route once the hypothesis is confirmed or ruled out against real data.
app.get('/api/debug-returns-gap', async (req, res) => {
  const {
    s1_from = '2026-07-01', s1_to = '2026-09-30',
    s2_from = '2026-10-01', s2_to = new Date(Date.now() - 86400000).toISOString().split('T')[0],
  } = req.query;
  const gapQuery = async (dateFrom, dateTo) => {
    const result = await pool.query(`
      WITH refund_qty AS (
        SELECT olr.sku, SUM(olr.quantity_refunded)::int AS refunded_units
        FROM amazon_order_line_refunds olr
        WHERE olr.refund_date::date BETWEEN $1 AND $2
        GROUP BY olr.sku
      ),
      matched_return_qty AS (
        SELECT acr.sku, SUM(acr.quantity)::int AS returned_units
        FROM amazon_customer_returns acr
        JOIN amazon_orders ao ON ao.amazon_order_id = acr.amazon_order_id
        LEFT JOIN LATERAL (
          SELECT olr.refund_date FROM amazon_order_line_refunds olr
          WHERE olr.amazon_order_id = acr.amazon_order_id AND olr.sku = acr.sku
          ORDER BY ABS(EXTRACT(EPOCH FROM (olr.refund_date - acr.return_date::timestamptz))) ASC
          LIMIT 1
        ) rf ON true
        WHERE COALESCE(rf.refund_date::date, acr.return_date) BETWEEN $1 AND $2
        GROUP BY acr.sku
      )
      SELECT
        COALESCE(r.sku, m.sku) AS sku,
        COALESCE(r.refunded_units, 0)::int AS refunded_units,
        COALESCE(m.returned_units, 0)::int AS returned_units,
        (COALESCE(r.refunded_units, 0) - COALESCE(m.returned_units, 0))::int AS gap_units
      FROM refund_qty r
      FULL OUTER JOIN matched_return_qty m ON m.sku = r.sku
      ORDER BY ABS(COALESCE(r.refunded_units, 0) - COALESCE(m.returned_units, 0)) DESC
    `, [dateFrom, dateTo]);
    const rows = result.rows;
    const totals = rows.reduce((acc, r) => ({
      refunded_units: acc.refunded_units + r.refunded_units,
      returned_units: acc.returned_units + r.returned_units,
      gap_units: acc.gap_units + r.gap_units,
    }), { refunded_units: 0, returned_units: 0, gap_units: 0 });
    return { from: dateFrom, to: dateTo, totals, top_skus: rows.slice(0, 15) };
  };
  try {
    const [period1, period2] = await Promise.all([gapQuery(s1_from, s1_to), gapQuery(s2_from, s2_to)]);
    res.json({ period1, period2 });
  } catch (err) { console.error(err); res.status(500).json({ error: err.message }); }
});

// ─── P&L Variance board ─────────────────────────────────────────────────────────────────
// Zebra-BI-style variance bridge: Gross Sales → (−Promos, −Returns) → Net Revenue →
// (−Std COGS, −Freight, −Listing Fees, −Fulfillment Fees) → Gross Margin →
// (−Ad Spend, −Storage, −Storage Surcharge, −Other Fees) → Profit. Every line is a plain
// positive magnitude (a cost going up always means a longer bar/a positive Δ —
// favorable/unfavorable lives in `direction`, not the sign), matching how the reference
// chart shows "Product cost" growing as a positive delta colored unfavorable rather than a
// more-negative number. Net Revenue/Gross Margin/Profit are the subtotal rows (`is_subtotal`).
//
// Δ% means two different things depending on where a line sits, both intentional:
// - Gross Sales → Net Revenue: the classic variance % (Δ ÷ |PY|) — "revenue grew 6.8%".
// - Everything from COGS down to Profit: the POINT change in (value ÷ that period's own Net
//   Revenue) — "Std COGS was 18% of revenue, now 21%, +3pt" — because that's what actually
//   says something about margin accretion/dilution, not a relative change in the cost
//   line's own prior size. Gross Margin's point delta here is the exact margin-% move
//   (gross_margin ÷ net_sales), the same ratio PVM's margin_pct_bridge uses.
//
// No root-cause insight text yet (removed while a real PVM reconciliation bug was fixed —
// see the git history of this endpoint); re-add once the base numbers have settled.
const HUGE_PCT_THRESHOLD = 20; // relative-% lines: "huge" once |Δ| >= this % of the comparison period's value
const HUGE_PP_THRESHOLD = 2.0; // point-% lines: "huge" once |Δ(% of revenue)| >= this many points

function bridgeLine(key, label, s1, s2, { direction = 'higher_better', relative = false, netRevenue1, netRevenue2, isSubtotal = false } = {}) {
  const delta = s2 - s1;
  const delta_pct = s1 !== 0 ? (delta / Math.abs(s1) * 100) : null;
  const row = { key, label, unit: 'currency', direction, s1, s2, delta, delta_pct, is_subtotal: isSubtotal, insight: null };
  if (relative) {
    row.huge = delta_pct !== null && Math.abs(delta_pct) >= HUGE_PCT_THRESHOLD;
  } else {
    const pct1 = netRevenue1 > 0 ? (s1 / netRevenue1 * 100) : 0;
    const pct2 = netRevenue2 > 0 ? (s2 / netRevenue2 * 100) : 0;
    row.delta_pp = pct2 - pct1;
    row.huge = Math.abs(row.delta_pp) >= HUGE_PP_THRESHOLD;
  }
  return row;
}

app.get('/api/pnl-variance', async (req, res) => {
  const { s1_from, s1_to, s2_from, s2_to, channel = 'all' } = req.query;
  if (!s1_from || !s1_to || !s2_from || !s2_to) {
    return res.status(400).json({ error: 's1_from, s1_to, s2_from and s2_to are required' });
  }
  try {
    const [pnl1, pnl2] = await Promise.all([
      computePnl({ from: s1_from, to: s1_to, channel }),
      computePnl({ from: s2_from, to: s2_to, channel }),
    ]);
    const t1 = pnl1.totals, t2 = pnl2.totals;
    const n = (v) => parseFloat(v || 0);
    const sym = pnl2.currency_symbol;
    const netRevenue1 = n(t1.net_sales), netRevenue2 = n(t2.net_sales);

    // Std COGS bundles demurrage/quality/other in with the base unit cost (and nets the
    // returns-COGS credit) — same "Standard" bucket PVM's own pvmBaseRows already uses,
    // kept separate only from Freight, so the two lines sum exactly to cogs.total.
    const stdCogs1 = n(t1.cogs.standard) + n(t1.cogs.demurrage) + n(t1.cogs.quality) + n(t1.cogs.other) + n(t1.cogs.returned);
    const stdCogs2 = n(t2.cogs.standard) + n(t2.cogs.demurrage) + n(t2.cogs.quality) + n(t2.cogs.other) + n(t2.cogs.returned);
    const freight1 = n(t1.cogs.freight), freight2 = n(t2.cogs.freight);
    // Scrap — write-off for returns Amazon marks as not sellable (see cogs.scrap in
    // computePnl). Kept out of the Std COGS bucket above on purpose: Std COGS unchanged,
    // Scrap additive, so the two still sum exactly to cogs.total.
    const scrap1 = n(t1.cogs.scrap), scrap2 = n(t2.cogs.scrap);

    // Listing Fees = everything in Fees except fulfillment/destruction (referral/closing/
    // digital services/giftwrap/shipping chargeback + their refund adjustments); Fulfillment
    // Fees = FBA + MCF (see PVM.js's own fulfillmentFeeLabel for why it's channel-dependent);
    // Destruction Fees = amazon_removal_fees — the three sum exactly to fees.total.
    const listingKeys = ['commission', 'commission_refunded', 'fixed_closing', 'variable_closing', 'digital_services', 'giftwrap', 'shipping_chargeback', 'refund_admin_fee'];
    const sumFees = (t, keys) => keys.reduce((s, k) => s + n(t.fees[k]), 0);
    const listingFees1 = sumFees(t1, listingKeys), listingFees2 = sumFees(t2, listingKeys);
    const fulfillmentFees1 = n(t1.fees.fba_fulfillment) + n(t1.fees.mcf);
    const fulfillmentFees2 = n(t2.fees.fba_fulfillment) + n(t2.fees.mcf);
    const fulfillmentLabel = channel === 'amazon' ? 'FBA Fees' : channel === 'shopify' ? 'MCF Fees' : 'Fulfillment Fees';
    const destructionFees1 = n(t1.fees.destruction), destructionFees2 = n(t2.fees.destruction);

    // Storage / Storage Surcharge are pattern-matched from Amazon's own itemized fee_type
    // strings (not hardcoded against a list we've confirmed against this account's real
    // data) — Other Fees is a residual plug, not a third independent filter, so the three
    // always sum exactly to OPEX regardless of whether "storage"/"surcharge" actually match
    // anything here.
    const isSurcharge = (k) => /surcharge/i.test(k);
    const isStorage = (k) => /storage/i.test(k) && !isSurcharge(k);
    const sumMatching = (accountFees, pred) => Object.entries(accountFees).reduce((s, [k, v]) => pred(k) ? s + n(v) : s, 0);
    const storage1 = sumMatching(t1.opex.other_fees.account_fees, isStorage);
    const storage2 = sumMatching(t2.opex.other_fees.account_fees, isStorage);
    const surcharge1 = sumMatching(t1.opex.other_fees.account_fees, isSurcharge);
    const surcharge2 = sumMatching(t2.opex.other_fees.account_fees, isSurcharge);
    const otherOpex1 = n(t1.opex.total) - storage1 - surcharge1;
    const otherOpex2 = n(t2.opex.total) - storage2 - surcharge2;

    const abs = Math.abs;
    const lines = [
      bridgeLine('gross_sales', 'Gross Sales', abs(n(t1.gross_sales)), abs(n(t2.gross_sales)), { relative: true }),
      bridgeLine('promos', 'Promos', abs(n(t1.total_discounts)), abs(n(t2.total_discounts)), { direction: 'lower_better', relative: true }),
      bridgeLine('returns', 'Returns', abs(n(t1.total_refunded)), abs(n(t2.total_refunded)), { direction: 'lower_better', relative: true }),
      bridgeLine('net_revenue', 'Net Revenue', netRevenue1, netRevenue2, { relative: true, isSubtotal: true }),
      bridgeLine('std_cogs', 'Std COGS', abs(stdCogs1), abs(stdCogs2), { direction: 'lower_better', netRevenue1, netRevenue2 }),
      bridgeLine('scrap', 'Scrap', abs(scrap1), abs(scrap2), { direction: 'lower_better', netRevenue1, netRevenue2 }),
      bridgeLine('freight', 'Freight', abs(freight1), abs(freight2), { direction: 'lower_better', netRevenue1, netRevenue2 }),
      bridgeLine('listing_fees', 'Listing Fees', abs(listingFees1), abs(listingFees2), { direction: 'lower_better', netRevenue1, netRevenue2 }),
      bridgeLine('fulfillment_fees', fulfillmentLabel, abs(fulfillmentFees1), abs(fulfillmentFees2), { direction: 'lower_better', netRevenue1, netRevenue2 }),
      bridgeLine('destruction_fees', 'Destruction Fees', abs(destructionFees1), abs(destructionFees2), { direction: 'lower_better', netRevenue1, netRevenue2 }),
      bridgeLine('gross_margin', 'Gross Margin', n(t1.gross_margin), n(t2.gross_margin), { netRevenue1, netRevenue2, isSubtotal: true }),
      bridgeLine('ppc_cost', 'Ad Spend', abs(n(t1.ppc_cost)), abs(n(t2.ppc_cost)), { direction: 'lower_better', netRevenue1, netRevenue2 }),
      bridgeLine('storage', 'Storage', abs(storage1), abs(storage2), { direction: 'lower_better', netRevenue1, netRevenue2 }),
      bridgeLine('storage_surcharge', 'Storage Surcharge', abs(surcharge1), abs(surcharge2), { direction: 'lower_better', netRevenue1, netRevenue2 }),
      bridgeLine('other_opex', 'Other Fees', abs(otherOpex1), abs(otherOpex2), { direction: 'lower_better', netRevenue1, netRevenue2 }),
      bridgeLine('profit', 'Profit', n(t1.profit), n(t2.profit), { netRevenue1, netRevenue2, isSubtotal: true }),
    ];

    res.json({
      scenario1: { from: s1_from, to: s1_to },
      scenario2: { from: s2_from, to: s2_to },
      currency_symbol: sym,
      huge_pct_threshold: HUGE_PCT_THRESHOLD,
      huge_pp_threshold: HUGE_PP_THRESHOLD,
      lines,
    });
  } catch (err) { console.error(err); res.status(500).json({ error: err.message }); }
});

// Sync status
app.get('/api/sync-status', async (req, res) => {
  try {
    const result = await pool.query('SELECT source, status, last_synced_at, records_synced, last_error FROM sync_state ORDER BY source');
    res.json(result.rows);
  } catch (err) { console.error(err); res.status(500).json({ error: err.message }); }
});

// ─── SALES FORECAST ──────────────────────────────────────────────────────
// Reads the output of the nightly forecast-service job (writes to sales_forecast /
// sales_forecast_exclusions). If that job hasn't run yet, sales_forecast is just empty -
// this still returns real historical actuals so the tab isn't blank, with has_forecast:false
// telling the UI to show a "not generated yet" state for the projection itself.
// Must stay ABOVE the app.get('*', ...) SPA fallback below - Express matches GET routes in
// registration order, so anything registered after that catch-all never gets reached and
// silently gets index.html back instead (exactly what broke this the first time).
app.get('/api/sales-forecast', async (req, res) => {
  const historyDays = Math.min(parseInt(req.query.history_days, 10) || 60, 365);
  // Both optional - null means "every brand"/"every country". brand matches
  // sku_parameters.brand exactly; country matches sales_forecast.country / v_sku_revenue's
  // COALESCE(shipping_country,'UNKNOWN') exactly (see migrateSalesForecastSchema's own
  // comment for why 'UNKNOWN' is a real, selectable group rather than being dropped).
  // Every query below that touches actual sales or the forecast applies both - see
  // run_for_sku/pipeline.run() in sales-forecast-service for why country-filtering the
  // forecast is meaningful at all: each (sku, country) pair was fit as its own fully
  // independent series, not derived by splitting a blended one after the fact.
  const brand = req.query.brand || null;
  const country = req.query.country || null;
  try {
    const reportingCurrency = await getReportingCurrency();
    const today = new Date().toISOString().split('T')[0];
    const fxRate = await getFxRate('GBP', reportingCurrency, today);
    const sym = { GBP: '£', USD: '$', EUR: '€' }[reportingCurrency] || '£';
    const fx = (n) => (parseFloat(n || 0) * fxRate);
    const brandSkuFilter = `($2::text IS NULL OR sku IN (SELECT sku FROM sku_parameters WHERE brand = $2))`;

    const [
      historyResult, forecastResult, skuResult, latestGenResult, skuSeriesResult, milestonesResult,
      pyDailyResult, py2DailyResult, unitsInputsResult, pendingInboundBySku, brandsResult, countriesResult,
    ] = await Promise.all([
      // "revenue" here means the same thing it means everywhere else in this app (Sales
      // Summary, Product Breakdown): order-line revenue net of discounts, MINUS refunds
      // for the period - not just v_sku_revenue.net_revenue on its own, which is
      // pre-refund and reads high against every other page's numbers.
      pool.query(`
        WITH rev AS (
          SELECT order_date::date AS date, SUM(net_revenue / vat_divisor(shipping_country))::numeric(12,2) AS revenue
          FROM v_sku_revenue
          WHERE order_date::date >= CURRENT_DATE - $1::int AND ${brandSkuFilter}
            AND ($3::text IS NULL OR COALESCE(shipping_country, 'UNKNOWN') = $3)
          GROUP BY 1
        ),
        ref AS (
          SELECT refund_date::date AS date, SUM(amount_refunded / vat_divisor(shipping_country))::numeric(12,2) AS refunded
          FROM v_refunds_by_date
          WHERE refund_date::date >= CURRENT_DATE - $1::int AND ${brandSkuFilter}
            AND ($3::text IS NULL OR COALESCE(shipping_country, 'UNKNOWN') = $3)
          GROUP BY 1
        )
        SELECT COALESCE(rev.date, ref.date) AS date, (COALESCE(rev.revenue, 0) - COALESCE(ref.refunded, 0))::numeric(12,2) AS revenue
        FROM rev FULL OUTER JOIN ref ON ref.date = rev.date
        ORDER BY 1
      `, [historyDays, brand, country]),
      pool.query(`
        SELECT forecast_date::date AS date,
          SUM(forecast_revenue)::numeric(12,2) AS revenue,
          SUM(COALESCE(low_revenue, forecast_revenue))::numeric(12,2) AS low,
          SUM(COALESCE(high_revenue, forecast_revenue))::numeric(12,2) AS high
        FROM sales_forecast
        WHERE forecast_date::date >= CURRENT_DATE
          AND ($1::text IS NULL OR sku IN (SELECT sku FROM sku_parameters WHERE brand = $1))
          AND ($2::text IS NULL OR country = $2)
        GROUP BY 1 ORDER BY 1
      `, [brand, country]),
      // Per-SKU: last 30d actual vs next 30d forecast, plus the stage/EOL config and any
      // outlier exclusions, so the UI can show why a number looks the way it does. Country
      // filters every revenue/forecast/exclusion CTE (a SKU not sold into the filtered
      // country correctly shows 0, not its whole-catalog total); brand filters only the
      // final SELECT (sp.brand), so all_skus stays catalog-wide and a brand-filtered-out
      // SKU is excluded as a whole row rather than zeroed.
      pool.query(`
        WITH last30_rev AS (
          SELECT sku, SUM(net_revenue / vat_divisor(shipping_country))::numeric(12,2) AS revenue
          FROM v_sku_revenue
          WHERE order_date::date >= CURRENT_DATE - INTERVAL '30 days'
            AND ($2::text IS NULL OR COALESCE(shipping_country, 'UNKNOWN') = $2)
          GROUP BY sku
        ),
        last30_ref AS (
          SELECT sku, SUM(amount_refunded / vat_divisor(shipping_country))::numeric(12,2) AS refunded
          FROM v_refunds_by_date
          WHERE refund_date::date >= CURRENT_DATE - INTERVAL '30 days' AND sku IS NOT NULL
            AND ($2::text IS NULL OR COALESCE(shipping_country, 'UNKNOWN') = $2)
          GROUP BY sku
        ),
        last30 AS (
          SELECT COALESCE(r.sku, f.sku) AS sku, (COALESCE(r.revenue, 0) - COALESCE(f.refunded, 0))::numeric(12,2) AS revenue
          FROM last30_rev r FULL OUTER JOIN last30_ref f ON f.sku = r.sku
        ),
        next30 AS (
          SELECT sku, SUM(forecast_revenue)::numeric(12,2) AS revenue
          FROM sales_forecast
          WHERE forecast_date::date > CURRENT_DATE AND forecast_date::date <= CURRENT_DATE + INTERVAL '30 days'
            AND ($2::text IS NULL OR country = $2)
          GROUP BY sku
        ),
        -- Country unfiltered: a SKU's stage/model can now genuinely differ by country (each
        -- is an independent fit - see pipeline.run()), so picking a representative one for
        -- the whole-catalog view is inherently approximate. Breaks ties deterministically by
        -- country name rather than leaving it to arbitrary row order.
        latest_stage AS (
          SELECT DISTINCT ON (sku) sku, stage_used, model_used, generated_at
          FROM sales_forecast
          WHERE $2::text IS NULL OR country = $2
          ORDER BY sku, forecast_date DESC, country
        ),
        exclusions AS (
          SELECT sku, COUNT(*)::int AS excluded_count, MAX(excluded_date) AS last_excluded_date,
            (ARRAY_AGG(reason ORDER BY excluded_date DESC))[1] AS last_reason
          FROM sales_forecast_exclusions
          WHERE $2::text IS NULL OR country = $2
          GROUP BY sku
        ),
        all_skus AS (
          SELECT sku FROM last30
          UNION SELECT sku FROM next30
          UNION SELECT sku FROM sku_forecast_config
        )
        SELECT a.sku, COALESCE(sp.product_name, ot.title) AS product_title, sp.image_url, sp.asin, sp.parent_asin, sp.brand,
          cfg.stage_override, COALESCE(cfg.is_end_of_life, false) AS is_end_of_life,
          ls.stage_used, ls.model_used, ls.generated_at,
          COALESCE(l30.revenue, 0) AS last_30d_revenue,
          COALESCE(n30.revenue, 0) AS next_30d_revenue,
          COALESCE(ex.excluded_count, 0) AS excluded_count, ex.last_excluded_date, ex.last_reason
        FROM all_skus a
        LEFT JOIN last30 l30 ON l30.sku = a.sku
        LEFT JOIN next30 n30 ON n30.sku = a.sku
        LEFT JOIN sku_forecast_config cfg ON cfg.sku = a.sku
        LEFT JOIN latest_stage ls ON ls.sku = a.sku
        LEFT JOIN exclusions ex ON ex.sku = a.sku
        LEFT JOIN sku_parameters sp ON sp.sku = a.sku
        LEFT JOIN LATERAL (
          SELECT title FROM amazon_order_lines WHERE sku = a.sku AND title IS NOT NULL
          ORDER BY synced_at DESC LIMIT 1
        ) ot ON true
        WHERE $1::text IS NULL OR sp.brand = $1
        ORDER BY n30.revenue DESC NULLS LAST, l30.revenue DESC NULLS LAST
      `, [brand, country]),
      pool.query(`SELECT MAX(generated_at) AS generated_at FROM sales_forecast`),
      // Per-SKU, per-day series (actual within the same history window, plus every
      // forecast row) - lets the tab re-aggregate the chart down to just the SKUs a user
      // has selected without a round trip, instead of only ever showing the full-catalog
      // aggregate the other four queries above compute.
      pool.query(`
        WITH actual_rev AS (
          SELECT sku, order_date::date AS date, SUM(net_revenue / vat_divisor(shipping_country))::numeric(12,2) AS revenue
          FROM v_sku_revenue
          WHERE sku IS NOT NULL AND order_date::date >= CURRENT_DATE - $1::int AND ${brandSkuFilter}
            AND ($3::text IS NULL OR COALESCE(shipping_country, 'UNKNOWN') = $3)
          GROUP BY sku, order_date::date
        ),
        actual_ref AS (
          SELECT sku, refund_date::date AS date, SUM(amount_refunded / vat_divisor(shipping_country))::numeric(12,2) AS refunded
          FROM v_refunds_by_date
          WHERE sku IS NOT NULL AND refund_date::date >= CURRENT_DATE - $1::int AND ${brandSkuFilter}
            AND ($3::text IS NULL OR COALESCE(shipping_country, 'UNKNOWN') = $3)
          GROUP BY sku, refund_date::date
        ),
        actual_by_sku AS (
          SELECT COALESCE(r.sku, f.sku) AS sku, COALESCE(r.date, f.date) AS date,
            (COALESCE(r.revenue, 0) - COALESCE(f.refunded, 0))::numeric(12,2) AS revenue
          FROM actual_rev r FULL OUTER JOIN actual_ref f ON f.sku = r.sku AND f.date = r.date
        )
        SELECT sku, date, revenue, NULL::numeric AS low, NULL::numeric AS high, true AS actual
        FROM actual_by_sku
        UNION ALL
        -- GROUP BY (not a raw per-row SELECT) - sales_forecast can now hold several rows
        -- per (sku, date), one per country (each fit independently - see pipeline.run()).
        -- Summing here reduces back to the catalog-wide per-(sku,date) total when no
        -- country filter is given (the shape this query has always returned), or to just
        -- the one matching country's row when a filter narrows it to a single group.
        SELECT sku, forecast_date AS date, SUM(forecast_revenue)::numeric(12,2) AS revenue,
          SUM(COALESCE(low_revenue, forecast_revenue))::numeric(12,2) AS low,
          SUM(COALESCE(high_revenue, forecast_revenue))::numeric(12,2) AS high, false AS actual
        FROM sales_forecast
        WHERE forecast_date::date >= CURRENT_DATE AND ${brandSkuFilter}
          AND ($3::text IS NULL OR country = $3)
        GROUP BY sku, forecast_date
        ORDER BY 1, 2
      `, [historyDays, brand, country]),
      // Monthly milestones: one row per calendar month from the start of the selected
      // actuals window through the end of the forecast horizon, each compared against
      // the SAME calendar month exactly one year earlier - a real PY comparator, not a
      // rolling 30-day window. PY is always looked up from actual data regardless of how
      // far back that falls, independent of $1 (history_days) - a month deep in the
      // forecast horizon needs a PY month from over a year ago, well outside any
      // reasonable "actuals window" a user would pick for the chart itself.
      pool.query(`
        WITH bounds AS (
          SELECT date_trunc('month', CURRENT_DATE - $1::int)::date AS start_month,
            date_trunc('month', CURRENT_DATE + INTERVAL '180 days')::date AS end_month
        ),
        months AS (
          SELECT generate_series(start_month, end_month, INTERVAL '1 month')::date AS month FROM bounds
        ),
        actual_rev AS (
          SELECT date_trunc('month', order_date::date)::date AS month,
            SUM(net_revenue / vat_divisor(shipping_country))::numeric(12,2) AS revenue
          FROM v_sku_revenue
          WHERE order_date::date >= (SELECT start_month FROM bounds) - INTERVAL '13 months' AND ${brandSkuFilter}
            AND ($3::text IS NULL OR COALESCE(shipping_country, 'UNKNOWN') = $3)
          GROUP BY 1
        ),
        actual_ref AS (
          SELECT date_trunc('month', refund_date::date)::date AS month,
            SUM(amount_refunded / vat_divisor(shipping_country))::numeric(12,2) AS refunded
          FROM v_refunds_by_date
          WHERE refund_date::date >= (SELECT start_month FROM bounds) - INTERVAL '13 months' AND ${brandSkuFilter}
            AND ($3::text IS NULL OR COALESCE(shipping_country, 'UNKNOWN') = $3)
          GROUP BY 1
        ),
        actual_by_month AS (
          SELECT COALESCE(r.month, f.month) AS month, (COALESCE(r.revenue, 0) - COALESCE(f.refunded, 0))::numeric(12,2) AS revenue
          FROM actual_rev r FULL OUTER JOIN actual_ref f ON f.month = r.month
        ),
        forecast_by_month AS (
          SELECT date_trunc('month', forecast_date::date)::date AS month, SUM(forecast_revenue)::numeric(12,2) AS revenue
          FROM sales_forecast
          WHERE forecast_date::date >= CURRENT_DATE AND ${brandSkuFilter}
            AND ($3::text IS NULL OR country = $3)
          GROUP BY 1
        )
        SELECT m.month,
          COALESCE(a.revenue, 0) AS actual_revenue,
          COALESCE(fc.revenue, 0) AS forecast_revenue,
          py.revenue AS py_revenue
        FROM months m
        LEFT JOIN actual_by_month a ON a.month = m.month
        LEFT JOIN forecast_by_month fc ON fc.month = m.month
        LEFT JOIN actual_by_month py ON py.month = (m.month - INTERVAL '1 year')::date
        ORDER BY m.month
      `, [historyDays, brand, country]),
      // Daily actuals for the PY (prior-year) comparator, at DAY grain AND per-SKU - so the
      // tooltip's "vs PY" can compare a single hovered day (Daily granularity) or a summed
      // week (Weekly) against the matching PY day/week, not just a whole month (`milestones`
      // above already covers Monthly), and so the chart's PY/PY-2 reference lines can be
      // re-aggregated down to a SKU selection the same way `sku_series` already lets the
      // actual/forecast line do (rather than always showing the whole-catalog total
      // regardless of which SKUs are selected). Covers the same 364-days-back window the
      // forecast-service's own PY blend uses (weekday-aligned, not a calendar year shift -
      // see sales-forecast-service/forecast.py's PY_SHIFT_DAYS), across the full display
      // range (actuals window back through the forecast horizon forward), independent of
      // history_days the same way `milestones` is.
      pool.query(`
        WITH rev AS (
          SELECT sku, order_date::date AS date, SUM(net_revenue / vat_divisor(shipping_country))::numeric(12,2) AS revenue
          FROM v_sku_revenue
          WHERE sku IS NOT NULL AND order_date::date BETWEEN (CURRENT_DATE - $1::int - 371) AND (CURRENT_DATE + 180 - 357)
            AND ${brandSkuFilter} AND ($3::text IS NULL OR COALESCE(shipping_country, 'UNKNOWN') = $3)
          GROUP BY sku, 2
        ),
        ref AS (
          SELECT sku, refund_date::date AS date, SUM(amount_refunded / vat_divisor(shipping_country))::numeric(12,2) AS refunded
          FROM v_refunds_by_date
          WHERE sku IS NOT NULL AND refund_date::date BETWEEN (CURRENT_DATE - $1::int - 371) AND (CURRENT_DATE + 180 - 357)
            AND ${brandSkuFilter} AND ($3::text IS NULL OR COALESCE(shipping_country, 'UNKNOWN') = $3)
          GROUP BY sku, 2
        )
        SELECT COALESCE(rev.sku, ref.sku) AS sku, COALESCE(rev.date, ref.date) AS date,
          (COALESCE(rev.revenue, 0) - COALESCE(ref.refunded, 0))::numeric(12,2) AS revenue
        FROM rev FULL OUTER JOIN ref ON ref.sku = rev.sku AND ref.date = rev.date
        ORDER BY 1, 2
      `, [historyDays, brand, country]),
      // Same as the PY query above, shifted a further 364 days back (728 total - two
      // whole years, weekday-aligned) - the chart's "PY-2" reference line.
      pool.query(`
        WITH rev AS (
          SELECT sku, order_date::date AS date, SUM(net_revenue / vat_divisor(shipping_country))::numeric(12,2) AS revenue
          FROM v_sku_revenue
          WHERE sku IS NOT NULL AND order_date::date BETWEEN (CURRENT_DATE - $1::int - 735) AND (CURRENT_DATE + 180 - 721)
            AND ${brandSkuFilter} AND ($3::text IS NULL OR COALESCE(shipping_country, 'UNKNOWN') = $3)
          GROUP BY sku, 2
        ),
        ref AS (
          SELECT sku, refund_date::date AS date, SUM(amount_refunded / vat_divisor(shipping_country))::numeric(12,2) AS refunded
          FROM v_refunds_by_date
          WHERE sku IS NOT NULL AND refund_date::date BETWEEN (CURRENT_DATE - $1::int - 735) AND (CURRENT_DATE + 180 - 721)
            AND ${brandSkuFilter} AND ($3::text IS NULL OR COALESCE(shipping_country, 'UNKNOWN') = $3)
          GROUP BY sku, 2
        )
        SELECT COALESCE(rev.sku, ref.sku) AS sku, COALESCE(rev.date, ref.date) AS date,
          (COALESCE(rev.revenue, 0) - COALESCE(ref.refunded, 0))::numeric(12,2) AS revenue
        FROM rev FULL OUTER JOIN ref ON ref.sku = rev.sku AND ref.date = rev.date
        ORDER BY 1, 2
      `, [historyDays, brand, country]),
      // Current sellable units + an average selling price per SKU, so each forecast-date
      // row's £ revenue can be converted into units for the chart tooltip's "Available
      // units" / "Incoming units" lines below - same avg30-with-last-price-fallback basis
      // used by /api/cashflow's procurement simulation, for consistency between the two.
      pool.query(`
        SELECT sp.sku,
          COALESCE(ls.fulfillable_quantity, 0)::int AS sellable,
          COALESCE(avg30.avg_price, lp.last_price) AS asp
        FROM sku_parameters sp
        LEFT JOIN LATERAL (
          SELECT fulfillable_quantity FROM amazon_inventory_snapshots
          WHERE sku = sp.sku ORDER BY snapshot_date DESC LIMIT 1
        ) ls ON true
        LEFT JOIN v_sku_last_price lp ON lp.sku = sp.sku
        LEFT JOIN LATERAL (
          SELECT SUM(gross_sales) / NULLIF(SUM(quantity), 0) AS avg_price
          FROM v_sku_revenue
          WHERE sku = sp.sku AND order_date::date >= CURRENT_DATE - 30
        ) avg30 ON true
      `),
      // Real pending inbound shipments per SKU (see fetchPendingInboundBySku above) - the
      // "incoming units" half of the available-units figure below.
      fetchPendingInboundBySku(),
      // Filter dropdown options - deliberately UNFILTERED by the current brand/country
      // selection (unlike every query above) so picking one filter never shrinks the other
      // dropdown's own options out from under the user.
      pool.query(`SELECT DISTINCT brand FROM sku_parameters WHERE brand IS NOT NULL ORDER BY 1`),
      pool.query(`SELECT DISTINCT COALESCE(shipping_country, 'UNKNOWN') AS country FROM v_sku_revenue ORDER BY 1`),
    ]);

    res.json({
      currency_symbol: sym,
      has_forecast: forecastResult.rows.length > 0,
      generated_at: latestGenResult.rows[0]?.generated_at || null,
      history: historyResult.rows.map(r => ({ date: r.date, revenue: fx(r.revenue).toFixed(2) })),
      forecast: forecastResult.rows.map(r => ({
        date: r.date, revenue: fx(r.revenue).toFixed(2), low: fx(r.low).toFixed(2), high: fx(r.high).toFixed(2),
      })),
      // sku_series rows are ordered by sku then date (see the query above), so a running
      // per-SKU cumulative-units-sold total can be accumulated in a single left-to-right
      // pass - reset whenever the SKU changes. Only forecast (non-actual) rows carry units
      // figures: "available units" is inherently forward-looking (current stock projected
      // ahead), and a historical actual day has no such projection to show.
      sku_series: (() => {
        const sellableBySku = new Map(unitsInputsResult.rows.map(r => [r.sku, r.sellable]));
        const aspBySku = new Map(unitsInputsResult.rows.map(r => [r.sku, parseFloat(r.asp || 0)]));
        let curSku = null, soldCum = 0;
        return skuSeriesResult.rows.map(r => {
          const base = {
            sku: r.sku, date: r.date, actual: r.actual,
            revenue: fx(r.revenue).toFixed(2),
            low: r.low === null ? null : fx(r.low).toFixed(2),
            high: r.high === null ? null : fx(r.high).toFixed(2),
          };
          if (r.sku !== curSku) { curSku = r.sku; soldCum = 0; }
          if (r.actual) return base;
          const asp = aspBySku.get(r.sku) || 0;
          if (asp <= 0) return base; // no price basis to convert £ forecast -> units
          soldCum += parseFloat(r.revenue || 0) / asp;
          const dateStr = typeof r.date === 'string' ? r.date : r.date.toISOString().slice(0, 10);
          const dayOffset = Math.round((new Date(dateStr + 'T00:00:00Z') - new Date(today + 'T00:00:00Z')) / 86400000);
          const incomingUnits = (pendingInboundBySku.get(r.sku) || [])
            .filter(e => e.day <= dayOffset)
            .reduce((sum, e) => sum + e.qty, 0);
          const sellable = sellableBySku.get(r.sku) || 0;
          return {
            ...base,
            available_units: Math.round(sellable - soldCum + incomingUnits),
            incoming_units: incomingUnits > 0 ? Math.round(incomingUnits) : 0,
          };
        });
      })(),
      milestones: milestonesResult.rows.map(r => {
        const total = parseFloat(r.actual_revenue || 0) + parseFloat(r.forecast_revenue || 0);
        const py = r.py_revenue === null ? null : parseFloat(r.py_revenue);
        const growthPct = (py && py > 0) ? ((total - py) / py) * 100 : null;
        return {
          month: r.month,
          revenue: fx(total).toFixed(2),
          py_revenue: py === null ? null : fx(py).toFixed(2),
          growth_pct: growthPct === null ? null : growthPct.toFixed(1),
          is_forecast: parseFloat(r.forecast_revenue || 0) > 0,
        };
      }),
      // Whole-catalog totals (used when no SKU is selected) - sum the per-sku rows below
      // rather than a separate query, so there's exactly one source of truth for this data.
      py_history: Object.entries(pyDailyResult.rows.reduce((acc, r) => {
        const d = typeof r.date === 'string' ? r.date : r.date.toISOString().slice(0, 10);
        acc[d] = (acc[d] || 0) + parseFloat(r.revenue || 0);
        return acc;
      }, {})).map(([date, revenue]) => ({ date, revenue: fx(revenue).toFixed(2) })),
      py2_history: Object.entries(py2DailyResult.rows.reduce((acc, r) => {
        const d = typeof r.date === 'string' ? r.date : r.date.toISOString().slice(0, 10);
        acc[d] = (acc[d] || 0) + parseFloat(r.revenue || 0);
        return acc;
      }, {})).map(([date, revenue]) => ({ date, revenue: fx(revenue).toFixed(2) })),
      // Per-SKU rows, mirroring sku_series' shape - lets the chart's PY/PY-2 reference
      // lines re-aggregate down to a SKU selection the same way the actual/forecast line
      // already does, instead of always showing the whole-catalog total regardless of
      // which SKUs are selected.
      py_sku_series: pyDailyResult.rows.map(r => ({ sku: r.sku, date: r.date, revenue: fx(r.revenue).toFixed(2) })),
      py2_sku_series: py2DailyResult.rows.map(r => ({ sku: r.sku, date: r.date, revenue: fx(r.revenue).toFixed(2) })),
      skus: skuResult.rows.map(r => ({
        sku: r.sku,
        product_title: r.product_title,
        image_url: r.image_url,
        asin: r.asin,
        parent_asin: r.parent_asin,
        brand: r.brand,
        stage: r.stage_override || r.stage_used || null,
        stage_override: r.stage_override,
        auto_stage: r.stage_used,
        is_end_of_life: r.is_end_of_life,
        model_used: r.model_used,
        generated_at: r.generated_at,
        last_30d_revenue: fx(r.last_30d_revenue).toFixed(2),
        next_30d_revenue: fx(r.next_30d_revenue).toFixed(2),
        excluded_count: r.excluded_count,
        last_excluded_date: r.last_excluded_date,
        last_exclusion_reason: r.last_reason,
      })),
      // Dropdown options for the Brand/Country filters above the chart - always the FULL
      // catalog-wide list (see the two queries above), independent of whichever brand/
      // country is currently selected.
      available_brands: brandsResult.rows.map(r => r.brand),
      available_countries: countriesResult.rows.map(r => r.country),
      selected_brand: brand,
      selected_country: country,
    });
  } catch (err) { console.error(err); res.status(500).json({ error: err.message }); }
});

// Sales Forecast — set a SKU's manual stage override and/or end-of-life flag. The nightly
// job always reads this before (re)fitting, so a user's choice here survives the next run
// until they change it again. Only the fields present in the body are touched - omitting
// stage_override leaves it as-is; sending stage_override: null clears back to auto-classify.
app.put('/api/sales-forecast/config/:sku', async (req, res) => {
  const { sku } = req.params;
  const VALID_STAGES = ['new', 'growth', 'mature', 'plateau', 'declining'];
  const hasStage = Object.prototype.hasOwnProperty.call(req.body, 'stage_override');
  const hasEol = Object.prototype.hasOwnProperty.call(req.body, 'is_end_of_life');
  if (!hasStage && !hasEol) return res.status(400).json({ error: 'stage_override or is_end_of_life required' });
  const stageOverride = hasStage ? (req.body.stage_override || null) : undefined;
  if (stageOverride !== undefined && stageOverride !== null && !VALID_STAGES.includes(stageOverride)) {
    return res.status(400).json({ error: `stage_override must be one of ${VALID_STAGES.join(', ')}, or null` });
  }
  const isEndOfLife = hasEol ? !!req.body.is_end_of_life : undefined;
  try {
    const existing = await pool.query('SELECT stage_override, is_end_of_life FROM sku_forecast_config WHERE sku = $1', [sku]);
    const prev = existing.rows[0] || { stage_override: null, is_end_of_life: false };
    const nextStage = hasStage ? stageOverride : prev.stage_override;
    const nextEol = hasEol ? isEndOfLife : prev.is_end_of_life;
    const result = await pool.query(`
      INSERT INTO sku_forecast_config (sku, stage_override, is_end_of_life, updated_at)
      VALUES ($1, $2, $3, NOW())
      ON CONFLICT (sku) DO UPDATE SET stage_override = $2, is_end_of_life = $3, updated_at = NOW()
      RETURNING sku, stage_override, is_end_of_life, updated_at
    `, [sku, nextStage, nextEol]);
    res.json({ ok: true, config: result.rows[0] });
  } catch (err) { console.error(err); res.status(500).json({ error: err.message }); }
});

// ─── CASH FLOW ────────────────────────────────────────────────────────────
// Daily projected cash position: the Sales Forecast tab's own output, converted from
// "revenue as it's earned" into "cash as it actually lands in the bank" (marketplace
// payout lag + a real historical fee/payout ratio, not the full top line), minus the
// manual assumptions from GET/PUT /api/cashflow-assumptions (planned inventory spend,
// known recurring/one-off outflows), running forward from a manually-entered opening
// balance. Must stay ABOVE the app.get('*', ...) SPA fallback below - same reasoning as
// the Sales Forecast routes above.
app.get('/api/cashflow', async (req, res) => {
  // sales_forecast itself only goes out 180 days (pipeline.HORIZON_DAYS in the forecast
  // service) - asking this endpoint to project further than its own input data covers
  // would just silently zero-fill the extra days, which reads as "no more sales ever"
  // rather than "we didn't ask the model to look that far".
  const horizonDays = Math.min(Math.max(parseInt(req.query.horizon_days, 10) || 180, 1), 180);
  try {
    const reportingCurrency = await getReportingCurrency();
    const todayStr = new Date().toISOString().split('T')[0];
    const fxRate = await getFxRate('GBP', reportingCurrency, todayStr);
    const sym = { GBP: '£', USD: '$', EUR: '€' }[reportingCurrency] || '£';
    const fx = (n) => (parseFloat(n || 0) * fxRate);
    const isoDate = (d) => (typeof d === 'string' ? d.slice(0, 10) : d.toISOString().slice(0, 10));
    const addDays = (dateStr, n) => {
      const d = new Date(dateStr + 'T00:00:00Z');
      d.setUTCDate(d.getUTCDate() + n);
      return d.toISOString().slice(0, 10);
    };

    let assumptionsResult = await pool.query('SELECT * FROM cashflow_assumptions ORDER BY id LIMIT 1');
    if (assumptionsResult.rows.length === 0) {
      assumptionsResult = await pool.query('INSERT INTO cashflow_assumptions DEFAULT VALUES RETURNING *');
    }
    const a = assumptionsResult.rows[0];

    // How far back real per-SKU-per-channel history needs to reach: far enough to cover
    // the gap since the last real settlement on the slower-paying channel (Shopify's is
    // irregular and can run several weeks between payouts), with margin.
    const CHANNEL_LOOKBACK_DAYS = 60;
    const SETTLEMENT_LOOKBACK_DAYS = 180;
    const AMAZON_CADENCE_FALLBACK_DAYS = 14;
    const SHOPIFY_CADENCE_FALLBACK_DAYS = 7;
    // FBA storage/disposal fees and the account subscription fee - the "account-level,
    // not-sales-driven" slice of ServiceFeeEventList (see amazon-spapi-proxy's finance
    // sync). Reserve debit/credit and coupon/deal participation fees are deliberately left
    // out: reserve movements are balance-sheet noise (they net to ~0 and aren't a real
    // cost), and coupon/deal fees are promo-decision-driven, not a steady run-rate like these.
    const ACCOUNT_FEE_TYPES = ['FBAStorageFee', 'FBALongTermStorageFee', 'FBADisposalFee', 'Subscription'];
    // Checked live against this account's real posting history: every FBAStorageFee/
    // FBALongTermStorageFee/FBADisposalFee/Subscription charge lands on EXACTLY the same
    // dates as the Amazon payout settlement (both land on the account's bi-weekly
    // statement) - so these are modeled as a lump sum on each projected Amazon settlement
    // date below (amazonSettlementOffsets), not smeared across every day, the same way the
    // settlement itself is a lump sum rather than a smooth daily trickle.
    //
    // PPC spend has no such real cadence to detect from - amazon_ppc_product_performance
    // only has a daily accrual/attribution date, not a billing date, and this account's
    // Amazon settlements never include an ad-spend line (confirmed: amazon_payouts.
    // total_other is £0 on every settlement), so it isn't paid through the marketplace
    // payout either. Amazon Ads' own documented default billing behavior is a ~30-day
    // invoicing cycle (or sooner if an account-specific spend threshold is hit first - not
    // something this account's synced data can detect) - an explicit stated assumption,
    // not a measured fact, the same way shipment lead times are assumed from status alone
    // elsewhere in this app. Modeled as one lump charge every 30 days, sized to the
    // trailing 30 days' actual spend (one cycle's worth), landing 30 days out from today
    // (today -> nothing known about where in a real cycle the account currently sits).
    const PPC_BILLING_CYCLE_DAYS = 30;

    const [
      perSkuHistoryResult, perSkuForecastResult, perSkuChannelMixResult,
      amazonRatioResult, shopifyRatioResult, amazonSettlementResult, shopifySettlementResult,
      accountFeesRatioWindowResult, ppcRecentResult,
    ] = await Promise.all([
      // Real (refund-netted) revenue, per SKU per channel, for the recent history window -
      // this is the exact truth for what already sold where, so the historical portion of
      // the inflow model needs no channel-mix ratio at all (only the forward FORECAST
      // portion below does, since sales_forecast has no channel column).
      pool.query(`
        WITH rev AS (
          SELECT sku, channel, order_date::date AS date,
            SUM(net_revenue / vat_divisor(shipping_country))::numeric(12,2) AS revenue
          FROM v_sku_revenue
          WHERE order_date::date >= CURRENT_DATE - $1::int AND order_date::date < CURRENT_DATE
            AND channel IN ('amazon', 'shopify')
          GROUP BY sku, channel, 3
        ),
        ref AS (
          SELECT sku, channel, refund_date::date AS date,
            SUM(amount_refunded / vat_divisor(shipping_country))::numeric(12,2) AS refunded
          FROM v_refunds_by_date
          WHERE refund_date::date >= CURRENT_DATE - $1::int AND refund_date::date < CURRENT_DATE
            AND channel IN ('amazon', 'shopify')
          GROUP BY sku, channel, 3
        )
        SELECT COALESCE(rev.sku, ref.sku) AS sku, COALESCE(rev.channel, ref.channel) AS channel,
          COALESCE(rev.date, ref.date) AS date,
          (COALESCE(rev.revenue, 0) - COALESCE(ref.refunded, 0))::numeric(12,2) AS revenue
        FROM rev FULL OUTER JOIN ref
          ON ref.sku = rev.sku AND ref.channel = rev.channel AND ref.date = rev.date
      `, [CHANNEL_LOOKBACK_DAYS]),
      // Per-SKU forecast, day by day - shared below by both the channel split and the
      // Procurement simulation further down, which each need this same per-SKU/per-day shape.
      pool.query(`
        -- SUMs across country (sales_forecast can now hold several rows per (sku, date),
        -- one per independently-forecast country - see pipeline.run()) - both downstream
        -- uses (cash INFLOW projection, procurement reorder sizing) are SKU/stock-level
        -- concerns that need the SKU's TOTAL demand across every market it sells into, not
        -- any one country's own figure. constrained is true if ANY country's forecast for
        -- that day was supply/EOL-constrained - the unconstrained-velocity floor in the
        -- procurement loop below should still kick in if part of the SKU's true demand is
        -- being suppressed somewhere, even if another country's slice wasn't.
        SELECT sku, forecast_date::date AS date, SUM(forecast_revenue) AS forecast_revenue,
          BOOL_OR(model_used LIKE '%supply_constrained%' OR model_used LIKE '%eol_cutoff%') AS constrained
        FROM sales_forecast
        WHERE forecast_date::date >= CURRENT_DATE AND forecast_date::date < CURRENT_DATE + $1::int
        GROUP BY sku, forecast_date::date
      `, [horizonDays]),
      // Trailing 180-day channel split, PER SKU - a single catalog-wide ratio would hide
      // real per-SKU variation (checked live against this account: per-SKU Shopify share
      // ranges from 0% to ~14% of that SKU's own revenue), so each SKU's channel-blind
      // forecast is split by its OWN trailing mix, not one blended catalog-wide number.
      pool.query(`
        SELECT sku, channel, SUM(net_revenue / vat_divisor(shipping_country))::numeric(12,2) AS revenue
        FROM v_sku_revenue
        WHERE order_date::date >= CURRENT_DATE - 180 AND channel IN ('amazon', 'shopify')
        GROUP BY sku, channel
      `),
      // Trailing (180d) fee ratio, NOT net_transfer/total_sales - net_transfer also carries
      // whatever a settlement period's beginning_balance happened to be, and an account that
      // ever goes through Amazon's reserve-hold/release cycle (near-zero payouts for months
      // while a rolling balance builds, then one lump-sum release) makes that ratio swing
      // wildly depending purely on whether a release fell inside the trailing window -
      // checked live against this account's real payout history: net_transfer/total_sales
      // ranged from 11% to 111%+ across different window lengths, while total_fees/total_sales
      // (both period-own figures, neither touched by reserve carryover) stayed 50-55% across
      // every window tried. Fees, not the balance-contaminated transfer amount, are what
      // actually scales with a period's own revenue.
      pool.query(`SELECT SUM(total_fees) AS fees, SUM(total_sales) AS gross FROM amazon_payouts WHERE fund_transfer_date >= CURRENT_DATE - 180`),
      // Shopify doesn't hold a rolling reserve the way Amazon's account above does, so
      // `amount` (the actual paid-out figure: gross_sales less fees/refunds/adjustments -
      // `net_amount` is a separate column the sync never populates, always 0) is a stable
      // basis here without the same caveat.
      pool.query(`SELECT SUM(amount) AS paid, SUM(gross_sales) AS gross FROM shopify_payouts WHERE payout_date >= CURRENT_DATE - 180`),
      // Real settlement dates, to detect each channel's ACTUAL payout cadence instead of
      // assuming a smooth daily lag - checked live against this account: Amazon settles
      // almost exactly every 14 days (lump sums), Shopify's payouts are sparse and irregular.
      pool.query(`SELECT DISTINCT fund_transfer_date::date AS date FROM amazon_payouts WHERE fund_transfer_date >= CURRENT_DATE - $1::int ORDER BY 1`, [SETTLEMENT_LOOKBACK_DAYS]),
      pool.query(`SELECT DISTINCT payout_date::date AS date FROM shopify_payouts WHERE status = 'paid' AND payout_date >= CURRENT_DATE - $1::int ORDER BY 1`, [SETTLEMENT_LOOKBACK_DAYS]),
      // Account-level fees (storage/disposal/subscription) over the SAME trailing window as
      // the Amazon fee ratio above, so (a) their amount can be subtracted out of that
      // ratio's fee total - they're modeled as their own explicit outflow below, and would
      // be double-counted if left blended into the sales-proportional ratio too - and (b)
      // dividing this total by the number of real Amazon settlements in the same window
      // gives the typical amount charged per settlement, used to size each future
      // lump-sum occurrence below.
      pool.query(`SELECT COALESCE(SUM(ABS(amount)), 0) AS total FROM amazon_account_fees WHERE fee_type = ANY($1::text[]) AND posted_date >= CURRENT_DATE - 180`, [ACCOUNT_FEE_TYPES]),
      // PPC (TACoS) spend - real ad cost, confirmed NOT deducted from the Amazon settlement
      // for this account (amazon_payouts.total_other, where Amazon would fold
      // ProductAdsPaymentEventList if it billed ads that way, is £0 on every settlement) -
      // it's charged separately, so it's a genuinely separate outflow, not part of the
      // payout ratio at all. Trailing PPC_BILLING_CYCLE_DAYS (one assumed billing cycle's
      // worth), sized to be charged as a single lump sum every PPC_BILLING_CYCLE_DAYS below.
      pool.query(`SELECT COALESCE(SUM(cost), 0) AS total FROM amazon_ppc_product_performance WHERE report_date::date >= CURRENT_DATE - $1::int AND report_date::date < CURRENT_DATE`, [PPC_BILLING_CYCLE_DAYS]),
    ]);

    // Clamped the same way this app's forecast model bounds its own growth-factor ratios -
    // a thin or noisy trailing window shouldn't be able to imply an absurd payout multiple.
    const clipRatio = (r) => Math.min(Math.max(r, 0.3), 1.1);
    const amazonRow = amazonRatioResult.rows[0];
    const amazonGross = parseFloat(amazonRow.gross || 0);
    // total_fees (from amazon_payouts) bundles order-level fees (referral, FBA fulfillment,
    // etc. - these genuinely scale with sales, so a ratio-of-settled-revenue is a reasonable
    // model for them) together with account-level fees like storage, which do NOT scale with
    // sales. Subtract the account-level slice back out so the ratio only represents the
    // sales-proportional part; the account-level part is added back separately below, timed
    // to land on the same settlement dates it actually posts on instead of this ratio.
    const accountFeesInRatioWindow = parseFloat(accountFeesRatioWindowResult.rows[0].total || 0);
    const amazonOrderLevelFees = Math.max(0, parseFloat(amazonRow.fees || 0) - accountFeesInRatioWindow);
    const amazonPayoutRatio = amazonGross > 0 ? clipRatio(1 - amazonOrderLevelFees / amazonGross) : 0.7;
    const shopifyRow = shopifyRatioResult.rows[0];
    const shopifyGross = parseFloat(shopifyRow.gross || 0);
    const shopifyPayoutRatio = shopifyGross > 0 ? clipRatio(parseFloat(shopifyRow.paid || 0) / shopifyGross) : 0.95;

    // Trailing one-cycle's-worth of PPC spend - charged as a single lump sum every
    // PPC_BILLING_CYCLE_DAYS below (not deducted from inflow directly: like storage/account
    // fees, it's not part of either marketplace's settlement for this account, it's
    // separate cash leaving the business).
    const ppcPerCycle = parseFloat(ppcRecentResult.rows[0].total || 0);

    // Per-SKU forecast, keyed for lookup - shared by the channel split right below and by
    // the Procurement simulation further down.
    const forecastBySku = new Map();
    for (const r of perSkuForecastResult.rows) {
      if (!forecastBySku.has(r.sku)) forecastBySku.set(r.sku, new Map());
      forecastBySku.get(r.sku).set(isoDate(r.date), { revenue: parseFloat(r.forecast_revenue), constrained: !!r.constrained });
    }

    // Per-SKU trailing channel mix, with a catalog-wide fallback for a SKU with no channel
    // history of its own yet (too new, or not yet listed on that channel).
    const skuChannelRevenue = new Map();
    for (const r of perSkuChannelMixResult.rows) {
      if (!skuChannelRevenue.has(r.sku)) skuChannelRevenue.set(r.sku, { amazon: 0, shopify: 0 });
      skuChannelRevenue.get(r.sku)[r.channel] = parseFloat(r.revenue);
    }
    let catalogAmazonRevenue = 0, catalogShopifyRevenue = 0;
    for (const v of skuChannelRevenue.values()) { catalogAmazonRevenue += v.amazon; catalogShopifyRevenue += v.shopify; }
    const catalogTotalRevenue = catalogAmazonRevenue + catalogShopifyRevenue;
    // No channel history at all yet (a brand new catalog) - default Amazon-only rather
    // than an arbitrary 50/50 guess, since every account synced by this app so far sells
    // there first.
    const catalogAmazonShare = catalogTotalRevenue > 0 ? catalogAmazonRevenue / catalogTotalRevenue : 1;
    const catalogShopifyShare = catalogTotalRevenue > 0 ? catalogShopifyRevenue / catalogTotalRevenue : 0;
    const skuChannelShare = (sku) => {
      const v = skuChannelRevenue.get(sku);
      const total = v ? v.amazon + v.shopify : 0;
      if (total <= 0) return { amazon: catalogAmazonShare, shopify: catalogShopifyShare };
      return { amazon: v.amazon / total, shopify: v.shopify / total };
    };

    // Catalog-wide per-channel revenue by date: real per-SKU-per-channel history (exact, no
    // ratio needed) for the past, each SKU's forecast split by ITS OWN trailing channel mix
    // for the future (sales_forecast itself carries no channel column).
    const amazonRevenueByDate = new Map();
    const shopifyRevenueByDate = new Map();
    const addRevenue = (map, date, amount) => map.set(date, (map.get(date) || 0) + amount);
    for (const r of perSkuHistoryResult.rows) {
      const date = isoDate(r.date);
      const amount = parseFloat(r.revenue);
      if (r.channel === 'amazon') addRevenue(amazonRevenueByDate, date, amount);
      else if (r.channel === 'shopify') addRevenue(shopifyRevenueByDate, date, amount);
    }
    for (const [sku, byDate] of forecastBySku) {
      const share = skuChannelShare(sku);
      for (const [date, info] of byDate) {
        addRevenue(amazonRevenueByDate, date, info.revenue * share.amazon);
        addRevenue(shopifyRevenueByDate, date, info.revenue * share.shopify);
      }
    }

    // Amazon/Shopify don't pay out daily - they settle in discrete lump sums on a cadence
    // (checked live: this account's Amazon payouts land almost exactly every 14 days;
    // Shopify's are sparser and irregular). Detect each channel's real cadence from its own
    // settlement history, project future settlement dates by stepping forward from the last
    // real one, then batch ALL revenue accrued in each period into ONE inflow landing on
    // that date - instead of smearing the same total across a smooth per-day lag, which is
    // not the shape any real marketplace payout takes.
    const dayOffset = (dateStr) => Math.round((new Date(dateStr) - new Date(todayStr)) / 86400000);
    const detectCadenceDays = (sortedDates, fallback) => {
      if (sortedDates.length < 2) return fallback;
      const gaps = [];
      for (let i = 1; i < sortedDates.length; i++) {
        const gap = dayOffset(sortedDates[i]) - dayOffset(sortedDates[i - 1]);
        if (gap > 0) gaps.push(gap);
      }
      if (!gaps.length) return fallback;
      gaps.sort((x, y) => x - y);
      const mid = Math.floor(gaps.length / 2);
      // Median, not mean - robust to a single anomalous gap (e.g. the reserve-hold period
      // found earlier for this account: near-zero payouts for months then one release).
      return gaps.length % 2 ? gaps[mid] : Math.round((gaps[mid - 1] + gaps[mid]) / 2);
    };
    const projectSettlementOffsets = (lastSettlementOffset, cadenceDays, horizon) => {
      const offsets = [];
      let cur = lastSettlementOffset;
      while (cur < horizon) { cur += cadenceDays; offsets.push(cur); }
      return offsets;
    };
    const batchIntoSettlements = (revenueByDate, lastSettlementOffset, offsets, payoutRatio, horizon) => {
      const events = [];
      let periodStartOffset = lastSettlementOffset + 1;
      // A channel whose last REAL settlement is far enough in the past (relative to its
      // detected cadence) projects several settlement dates that land before "today" -
      // there's no future event to attach that period's revenue to, so carry it forward
      // instead of dropping it: it's real, already-accrued revenue that hasn't been paid
      // out yet, and lands in the next settlement that's actually still ahead of us.
      let carried = 0;
      for (const settleOffset of offsets) {
        let periodRevenue = carried;
        for (let d = periodStartOffset; d <= settleOffset; d++) periodRevenue += revenueByDate.get(addDays(todayStr, d)) || 0;
        if (settleOffset >= 0 && settleOffset < horizon) {
          events.push({ day: settleOffset, amount: periodRevenue * payoutRatio });
          carried = 0;
        } else if (settleOffset < 0) {
          carried = periodRevenue;
        } else {
          carried = 0;
        }
        periodStartOffset = settleOffset + 1;
      }
      return events;
    };

    const amazonSettlementDates = amazonSettlementResult.rows.map(r => isoDate(r.date));
    const shopifySettlementDates = shopifySettlementResult.rows.map(r => isoDate(r.date));
    const amazonCadenceDays = detectCadenceDays(amazonSettlementDates, AMAZON_CADENCE_FALLBACK_DAYS);
    const shopifyCadenceDays = detectCadenceDays(shopifySettlementDates, SHOPIFY_CADENCE_FALLBACK_DAYS);
    const lastAmazonSettlementOffset = amazonSettlementDates.length
      ? dayOffset(amazonSettlementDates[amazonSettlementDates.length - 1]) : -amazonCadenceDays;
    const lastShopifySettlementOffset = shopifySettlementDates.length
      ? dayOffset(shopifySettlementDates[shopifySettlementDates.length - 1]) : -shopifyCadenceDays;
    const amazonSettlementOffsets = projectSettlementOffsets(lastAmazonSettlementOffset, amazonCadenceDays, horizonDays);
    const shopifySettlementOffsets = projectSettlementOffsets(lastShopifySettlementOffset, shopifyCadenceDays, horizonDays);
    const amazonSettlementEvents = batchIntoSettlements(amazonRevenueByDate, lastAmazonSettlementOffset, amazonSettlementOffsets, amazonPayoutRatio, horizonDays);
    const shopifySettlementEvents = batchIntoSettlements(shopifyRevenueByDate, lastShopifySettlementOffset, shopifySettlementOffsets, shopifyPayoutRatio, horizonDays);
    // Typical storage/disposal/subscription charge PER settlement (trailing 180-day total
    // of those fee types / number of real Amazon settlements in that same window) - sized
    // this way (rather than a daily rate) since the real occurrences are lump sums, not a
    // smooth trickle (see ACCOUNT_FEE_TYPES' own comment above for the live-data evidence).
    const accountFeePerSettlement = accountFeesInRatioWindow / Math.max(amazonSettlementDates.length, 1);
    // PPC has no real billing-date history to detect a cadence from (see PPC_BILLING_CYCLE_DAYS'
    // own comment above) - reuses the same offset-projection helper as the settlements
    // above, just with an assumed cadence instead of a detected one. Starting offset of 0
    // ("last charge was today") means the first PROJECTED charge lands PPC_BILLING_CYCLE_DAYS
    // out, not today - nothing in this account's synced data says a charge is due today.
    const ppcOffsets = projectSettlementOffsets(0, PPC_BILLING_CYCLE_DAYS, horizonDays);

    // Labeled per-day breakdown, not just the daily total - surfaced in the response
    // (inflow_items/outflow_items on each `daily` row) so the chart's tooltip can show
    // exactly what made up a given day's inflow/outflow, not just the aggregate figure.
    const inflowsByDate = new Map();
    const inflowItemsByDate = new Map();
    const addInflow = (dateStr, amount, label) => {
      if (!amount) return;
      inflowsByDate.set(dateStr, (inflowsByDate.get(dateStr) || 0) + amount);
      if (!inflowItemsByDate.has(dateStr)) inflowItemsByDate.set(dateStr, []);
      inflowItemsByDate.get(dateStr).push({ label, amount });
    };
    for (const e of amazonSettlementEvents) addInflow(addDays(todayStr, e.day), e.amount, 'Amazon settlement');
    for (const e of shopifySettlementEvents) addInflow(addDays(todayStr, e.day), e.amount, 'Shopify settlement');

    const outflowsByDate = new Map();
    const outflowItemsByDate = new Map();
    const addOutflow = (dateStr, amount, label) => {
      if (!amount) return;
      outflowsByDate.set(dateStr, (outflowsByDate.get(dateStr) || 0) + amount);
      if (!outflowItemsByDate.has(dateStr)) outflowItemsByDate.set(dateStr, []);
      outflowItemsByDate.get(dateStr).push({ label, amount });
    };
    // known_outflows expanded into concrete dated occurrences within the horizon - see the
    // shape documented on GET /api/cashflow-assumptions.
    for (const o of (a.known_outflows || [])) {
      const amount = parseFloat(o.amount || 0);
      if (!amount) continue;
      const label = o.label || 'Known outflow';
      if (o.type === 'one_time') {
        if (o.date && o.date >= todayStr && o.date < addDays(todayStr, horizonDays)) addOutflow(o.date, amount, label);
      } else if (o.type === 'monthly') {
        const day = Math.min(Math.max(parseInt(o.day_of_month, 10) || 1, 1), 28);
        for (let i = 0; i < horizonDays; i++) {
          const d = addDays(todayStr, i);
          if (parseInt(d.slice(8, 10), 10) !== day) continue;
          if (o.start_date && d < o.start_date) continue;
          if (o.end_date && d > o.end_date) continue;
          addOutflow(d, amount, label);
        }
      }
    }

    // Storage/account fees land on the same dates the Amazon settlement itself does (see
    // ACCOUNT_FEE_TYPES' own comment above); PPC lands on its own assumed 30-day cycle -
    // both as a single lump sum per occurrence, not smeared across every day in between.
    if (accountFeePerSettlement > 0) {
      for (const offset of amazonSettlementOffsets) addOutflow(addDays(todayStr, offset), accountFeePerSettlement, 'Storage & account fees');
    }
    if (ppcPerCycle > 0) {
      for (const offset of ppcOffsets) addOutflow(addDays(todayStr, offset), ppcPerCycle, 'PPC');
    }

    // Procurement: for every SKU whose parent ASIN has configured replenishment
    // assumptions (Settings -> Procurement), simulate day by day when it'll need
    // reordering and add the resulting cash outflow. A SKU whose parent has no configured
    // assumptions contributes no procurement outflow at all - there's no manual-guess
    // fallback bucket anymore (that was supplier_payment_terms_days/planned_spend_Nd on
    // cashflow_assumptions, dropped as redundant once this per-product simulation existed).
    const [skuInputsResult, procurementAssumptionsResult] = await Promise.all([
      pool.query(`
        -- A SKU with no parent_asin is a standalone listing, not part of a variant family -
        -- its own ASIN is its family of one, matching GET /api/procurement-assumptions so a
        -- loose ASIN configured there actually gets simulated here too.
        SELECT sp.sku, COALESCE(sp.parent_asin, sp.asin) AS parent_asin,
          -- sku_parameters.product_name is often unpopulated - same order-line-title
          -- fallback used elsewhere (Inventory, Sales Forecast, Product Breakdown) so a
          -- procurement order can be reported by its real listing name, not just its SKU.
          COALESCE(sp.product_name, ot.title) AS product_name,
          sp.image_url, sp.asin,
          COALESCE(ls.fulfillable_quantity, 0)::int AS sellable,
          COALESCE(avg30.avg_price, lp.last_price) AS asp,
          COALESCE(ce.unit_cogs, sp.unit_cogs, 0) AS unit_cogs,
          COALESCE(cy.units, 0) AS cy_trailing_units,
          COALESCE(pyt.units, 0) AS py_trailing_units,
          COALESCE(pyf.units, 0) AS py_forward_units
        FROM sku_parameters sp
        -- Same three trailing/PY windows as /api/procurement-risk and sales-forecast-
        -- service's _seasonal_velocity (db.fetch_supply_inputs) - feeds the SAME
        -- unconstrained-demand formula below, used as a floor under the forecast-derived
        -- velocity so a currently-out-of-stock SKU's own (correctly) zeroed-out forecast
        -- doesn't also zero out its reorder trigger - see dailyVelocity below.
        LEFT JOIN LATERAL (
          SELECT SUM(aol.quantity)::int AS units FROM amazon_order_lines aol
          JOIN amazon_orders ao ON ao.amazon_order_id = aol.amazon_order_id
          WHERE aol.sku = sp.sku AND ao.status != 'Canceled' AND ao.order_date::date >= CURRENT_DATE - 89
        ) cy ON true
        LEFT JOIN LATERAL (
          SELECT SUM(aol.quantity)::int AS units FROM amazon_order_lines aol
          JOIN amazon_orders ao ON ao.amazon_order_id = aol.amazon_order_id
          WHERE aol.sku = sp.sku AND ao.status != 'Canceled'
            AND ao.order_date::date BETWEEN (CURRENT_DATE - INTERVAL '1 year' - INTERVAL '89 days')::date AND (CURRENT_DATE - INTERVAL '1 year')::date
        ) pyt ON true
        LEFT JOIN LATERAL (
          SELECT SUM(aol.quantity)::int AS units FROM amazon_order_lines aol
          JOIN amazon_orders ao ON ao.amazon_order_id = aol.amazon_order_id
          WHERE aol.sku = sp.sku AND ao.status != 'Canceled'
            AND ao.order_date::date BETWEEN (CURRENT_DATE - INTERVAL '1 year')::date AND (CURRENT_DATE - INTERVAL '1 year' + INTERVAL '89 days')::date
        ) pyf ON true
        -- End-of-life SKUs are deliberately excluded from replenishment planning - the
        -- Sales Forecast tab's EOL flag (Settings -> per-SKU "End of life" checkbox) means
        -- "don't expect this to keep selling", so simulating a reorder for it here would
        -- contradict that and show a spend the business never intends to make.
        LEFT JOIN sku_forecast_config cfg ON cfg.sku = sp.sku
        LEFT JOIN LATERAL (
          SELECT fulfillable_quantity FROM amazon_inventory_snapshots
          WHERE sku = sp.sku ORDER BY snapshot_date DESC LIMIT 1
        ) ls ON true
        LEFT JOIN LATERAL (
          SELECT title FROM amazon_order_lines WHERE sku = sp.sku AND title IS NOT NULL ORDER BY synced_at DESC LIMIT 1
        ) ot ON true
        LEFT JOIN v_sku_last_price lp ON lp.sku = sp.sku
        -- Average selling price over the trailing 30 days, not a single last transaction's
        -- price - one order (a multi-buy line, a mid-window price change, a heavy discount)
        -- can make the single "last price" a noisy, unrepresentative basis for converting a
        -- revenue forecast into units. Falls back to the single last price for a SKU with no
        -- sales in the last 30 days (too new, or too slow-moving) rather than going unpriced.
        LEFT JOIN LATERAL (
          SELECT SUM(gross_sales) / NULLIF(SUM(quantity), 0) AS avg_price
          FROM v_sku_revenue
          WHERE sku = sp.sku AND order_date::date >= CURRENT_DATE - 30
        ) avg30 ON true
        LEFT JOIN LATERAL (
          -- unit_cogs is entered in cogs_entries.cogs_currency (GBP/USD/EUR) - convert to
          -- GBP at today's rate (this is a forward-looking cost estimate, not a historical
          -- order match, so "today" is the right anchor, not an order date) before it's
          -- combined with the GBP-native forecast/inflow figures elsewhere in this route.
          SELECT ce0.unit_cogs * COALESCE(fx.rate, 1) AS unit_cogs
          FROM cogs_entries ce0
          LEFT JOIN LATERAL (
            SELECT rate FROM exchange_rates
            WHERE base_currency = ce0.cogs_currency AND target_currency = 'GBP'
              AND date <= CURRENT_DATE
            ORDER BY date DESC LIMIT 1
          ) fx ON ce0.cogs_currency IS DISTINCT FROM 'GBP'
          WHERE ce0.sku = sp.sku AND ce0.effective_from <= CURRENT_DATE
            AND (ce0.effective_to IS NULL OR ce0.effective_to >= CURRENT_DATE)
          ORDER BY ce0.effective_from DESC LIMIT 1
        ) ce ON true
        WHERE COALESCE(sp.parent_asin, sp.asin) IS NOT NULL AND COALESCE(cfg.is_end_of_life, false) = false
      `),
      pool.query('SELECT * FROM procurement_assumptions'),
    ]);
    const procurementByParent = new Map(procurementAssumptionsResult.rows.map(r => [r.parent_asin, r]));
    // Real shipments already placed and in transit (see /api/shipments/
    // /api/procurement-risk) - seeded into each SKU's simulation below as REAL starting
    // pending arrivals, so it doesn't simulate a redundant new order (and outflow) for
    // stock that's already on the way. Only the assumed ARRIVAL is seeded, never an
    // outflow for it - that payment already happened in the past (when the real PO was
    // placed), not something this forward-looking projection should add again.
    const pendingInboundBySku = await fetchPendingInboundBySku();

    // Flat 2-week safety-stock cushion on the reorder TRIGGER only (not the order quantity)
    // - a percentage-of-lead-time buffer (the original 10% design) gives almost no real
    // cushion for a short lead time and an oversized one for a long lead time; an absolute
    // number of days' worth of extra stock is what "keep 2 weeks to a month of safety
    // stock" actually means, independent of how long the product takes to arrive. Global
    // for now (applies to every SKU); can move to a per-parent-ASIN setting later if a
    // specific product needs its own buffer.
    const SAFETY_STOCK_DAYS = 14;
    // Same PY-seasonal-adjusted velocity formula as /api/inventory's "days of inventory
    // left", /api/procurement-risk, and sales-forecast-service's _seasonal_velocity -
    // ported (not shared, four different call sites in two different runtimes) so all
    // four agree on "how fast would this SKU actually sell, independent of whether it
    // currently has stock to sell". See dailyVelocity below for why this specific route
    // needs that unconstrained figure, not just the forecast on its own.
    const seasonalVelocity = (row) => {
      const cy = row.cy_trailing_units, pyTrailing = row.py_trailing_units, pyForward = row.py_forward_units;
      if (pyForward > 0) {
        const growth = pyTrailing > 0 ? (cy - pyTrailing) / pyTrailing : 0;
        return Math.max(0, (pyForward / 90) * (1 + growth));
      }
      if (cy > 0) return cy / 90;
      return 0;
    };
    const procurementOrders = []; // surfaced in the response so a cash outflow isn't a
    // mystery number - same "always show why" convention as Sales Forecast's exclusions.
    for (const row of skuInputsResult.rows) {
      const pa = procurementByParent.get(row.parent_asin);
      if (!pa) continue; // unconfigured - no procurement outflow modeled for this SKU yet
      const asp = parseFloat(row.asp || 0);
      const unitCost = parseFloat(row.unit_cogs || 0);
      if (asp <= 0 || unitCost <= 0) continue; // no price/cost basis to convert £ forecast -> units or units -> £
      const skuForecast = forecastBySku.get(row.sku);
      // The sales forecast correctly shows ~0 revenue for a day the supply-constrained
      // model expects to be out of stock (see Sales Forecast's own constrained-forecast
      // logic) - exactly right for projecting realistic cash INFLOW, but wrong as the
      // demand signal for deciding whether/how much to REORDER: a SKU already at 0 stock
      // with no shipment would otherwise look like it has ~0 demand and never trigger a
      // reorder, when the truth is the opposite - it has real demand with nothing to meet
      // it. Floors (never overrides) the forecast-derived rate at the unconstrained
      // seasonal velocity on any day the forecast flags as supply/EOL-constrained - a day
      // the model projects has already recovered (e.g. the synthetic post-lead-time
      // restock assumption - see sales-forecast-service's apply_replenishment_assumption)
      // keeps its own, more specific figure via the max() below, since it's likely more
      // accurate than the flat baseline; only an actually-suppressed day gets floored.
      // Note `constrained` is a per-RUN flag (model_used is one string per SKU, not
      // recomputed per day), so every day of a SKU that was constrained ANYWHERE in its
      // horizon gets this floor applied, not just the specific days that were scaled down
      // - harmless (max() is a no-op) wherever that day's own forecast is already higher.
      const unconstrainedVelocity = seasonalVelocity(row);
      const dailyVelocity = Array.from({ length: horizonDays }, (_, i) => {
        const info = skuForecast ? skuForecast.get(addDays(todayStr, i)) : undefined;
        if (!info) return 0;
        const forecastVelocity = info.revenue / asp;
        return info.constrained ? Math.max(forecastVelocity, unconstrainedVelocity) : forecastVelocity;
      });
      const leadDays = pa.procurement_lead_days;
      const paymentDaysAfterOrder = pa.payment_days_after_order;
      const moq = pa.moq || 1;

      let stock = row.sellable;
      // Seed with real in-transit shipments (not simulated future orders) - the loop's
      // own "one order in flight at a time" rule below then naturally holds off
      // simulating a NEW order until whatever's really already coming has arrived.
      const pendingArrivals = (pendingInboundBySku.get(row.sku) || [])
        .filter(e => e.day < horizonDays)
        .map(e => ({ day: e.day, qty: e.qty }));
      for (let day = 0; day < horizonDays; day++) {
        for (let i = pendingArrivals.length - 1; i >= 0; i--) {
          if (pendingArrivals[i].day === day) { stock += pendingArrivals[i].qty; pendingArrivals.splice(i, 1); }
        }
        stock = Math.max(0, stock - dailyVelocity[day]);
        if (pendingArrivals.length > 0) continue; // one order in flight at a time
        const windowEnd = Math.min(day + leadDays, horizonDays);
        let sumV = 0, n = 0;
        for (let d = day; d < windowEnd; d++) { sumV += dailyVelocity[d]; n++; }
        const avgVelocity = n > 0 ? sumV / n : 0;
        if (avgVelocity <= 0) continue;
        const reorderPoint = (leadDays + SAFETY_STOCK_DAYS) * avgVelocity;
        if (stock > reorderPoint) continue;
        // Base order size is the SKU's own forecasted units summed over the lead window
        // (sumV, not leadDays*avgVelocity - identical in the common case, but sumV stays
        // correct right at the end of the horizon where the window gets clipped and n <
        // leadDays, when an average-based figure would overstate it) - "the units needed
        // to cover the sales forecast" for however long this order has to last before
        // the next one can land.
        //
        // SAFETY_STOCK_DAYS worth of extra units is added ONLY when stock is already
        // AT OR BELOW ZERO right as this order is placed (checked against `stock`, the
        // real inventory level this simulation has been tracking from row.sellable) - a
        // routine reorder triggered with a healthy buffer still on hand doesn't need
        // padding (it'll land with SAFETY_STOCK_DAYS still intact, by the reorder point's
        // own design); one triggered too late, or by a demand spike, comes back with real
        // cushion instead of landing exactly empty-handed and immediately at risk again.
        const missingUnitsNow = stock <= 0;
        const safetyQty = missingUnitsNow ? SAFETY_STOCK_DAYS * avgVelocity : 0;
        const demandQty = sumV + safetyQty;
        // MOQ floor: a supplier won't ship an order below their minimum, so demand alone
        // isn't a placeable order quantity below it - "if demand is below the MOQ, the
        // outflow is the MOQ quantity; if demand is higher, go with demand" (Settings ->
        // Procurement's per-product MOQ field). Never shrinks an order that's already above
        // MOQ on its own.
        const orderQty = Math.max(demandQty, moq);
        const moqApplied = moq > demandQty;
        const arrivalDay = day + leadDays;
        pendingArrivals.push({ day: arrivalDay, qty: orderQty });
        const paymentDay = day + paymentDaysAfterOrder;
        const amount = orderQty * unitCost;
        if (paymentDay >= 0 && paymentDay < horizonDays) addOutflow(addDays(todayStr, paymentDay), amount, `Restock: ${row.sku}`);
        procurementOrders.push({
          sku: row.sku, parent_asin: row.parent_asin, product_name: row.product_name,
          image_url: row.image_url, asin: row.asin,
          trigger_date: addDays(todayStr, day), arrival_date: addDays(todayStr, arrivalDay),
          payment_date: addDays(todayStr, paymentDay),
          order_qty: Math.round(orderQty), amount: fx(amount).toFixed(2),
          includes_safety_stock: missingUnitsNow,
          safety_stock_qty: missingUnitsNow ? Math.round(safetyQty) : 0,
          moq, includes_moq_floor: moqApplied,
        });
      }
    }

    let balance = fx(a.opening_bank_balance || 0);
    const daily = [];
    let minBalance = balance, minBalanceDate = todayStr;
    let thresholdBreachDate = null;
    const threshold = fx(a.minimum_cash_threshold || 0);
    // Estimated credit-line draw needed to keep the account AT the configured minimum
    // threshold on any day cash alone would otherwise fall below it - drawn only as
    // needed and assumed paid back the moment projected cash recovers past the threshold
    // on its own. No interest/repayment-schedule modeling: there's no such assumption
    // configured anywhere in this app to base one on, so this is "how big a credit line
    // would you need", not a real drawdown/repayment ledger. Threshold unconfigured (0)
    // degrades to "stay above zero" rather than needing special-casing.
    let maxCreditUtilization = 0, maxCreditUtilizationDate = null;
    for (let i = 0; i < horizonDays; i++) {
      const date = addDays(todayStr, i);
      const inflow = fx(inflowsByDate.get(date) || 0);
      const outflow = fx(outflowsByDate.get(date) || 0);
      balance += inflow - outflow;
      if (balance < minBalance) { minBalance = balance; minBalanceDate = date; }
      if (thresholdBreachDate === null && balance < threshold) thresholdBreachDate = date;
      const creditUtilization = Math.max(0, threshold - balance);
      if (creditUtilization > maxCreditUtilization) { maxCreditUtilization = creditUtilization; maxCreditUtilizationDate = date; }
      daily.push({
        date, inflow: inflow.toFixed(2), outflow: outflow.toFixed(2),
        net: (inflow - outflow).toFixed(2), balance: balance.toFixed(2),
        credit_utilization: creditUtilization.toFixed(2),
        // Itemized breakdown of what made up this day's inflow/outflow, same labels used
        // for procurement_orders/recurring_costs elsewhere in this response - for the
        // chart tooltip to show exactly what landed, not just the day's total.
        inflow_items: (inflowItemsByDate.get(date) || []).map(it => ({ label: it.label, amount: fx(it.amount).toFixed(2) })),
        outflow_items: (outflowItemsByDate.get(date) || []).map(it => ({ label: it.label, amount: fx(it.amount).toFixed(2) })),
      });
    }

    const balanceAsOfDate = a.balance_as_of_date ? isoDate(a.balance_as_of_date) : null;
    const staleDays = balanceAsOfDate ? Math.round((new Date(todayStr) - new Date(balanceAsOfDate)) / 86400000) : null;

    res.json({
      currency_symbol: sym,
      today: todayStr,
      has_forecast: perSkuForecastResult.rows.length > 0,
      assumptions: {
        ...a,
        opening_bank_balance: fx(a.opening_bank_balance || 0).toFixed(2),
        minimum_cash_threshold: fx(a.minimum_cash_threshold || 0).toFixed(2),
      },
      balance_stale_days: staleDays,
      // Catalog-wide, trailing-180d - informational only now (the actual inflow above uses
      // each SKU's OWN channel mix; this blended figure is a summary, not an input).
      channel_mix: { amazon: catalogAmazonShare, shopify: catalogShopifyShare },
      payout_ratios: { amazon: amazonPayoutRatio, shopify: shopifyPayoutRatio },
      settlement: {
        amazon: {
          cadence_days: amazonCadenceDays,
          last_settlement_date: amazonSettlementDates.length ? amazonSettlementDates[amazonSettlementDates.length - 1] : null,
          next_settlement_date: addDays(todayStr, amazonSettlementOffsets[0]),
        },
        shopify: {
          cadence_days: shopifyCadenceDays,
          last_settlement_date: shopifySettlementDates.length ? shopifySettlementDates[shopifySettlementDates.length - 1] : null,
          next_settlement_date: addDays(todayStr, shopifySettlementOffsets[0]),
        },
      },
      // Recurring, non-sales-proportional costs folded into the outflow above as discrete
      // lump sums on their own real/assumed cadence (not a smooth daily rate) - surfaced
      // here so that outflow isn't a mystery number, same "always show why" convention as
      // procurement_orders.
      recurring_costs: {
        ppc: {
          amount_per_cycle: fx(ppcPerCycle).toFixed(2), cycle_days: PPC_BILLING_CYCLE_DAYS,
          next_charge_date: ppcOffsets.length ? addDays(todayStr, ppcOffsets[0]) : null,
        },
        storage_and_account_fees: {
          amount_per_settlement: fx(accountFeePerSettlement).toFixed(2), cadence_days: amazonCadenceDays,
          next_charge_date: amazonSettlementOffsets.length ? addDays(todayStr, amazonSettlementOffsets[0]) : null,
        },
      },
      daily,
      min_balance: minBalance.toFixed(2),
      min_balance_date: minBalanceDate,
      threshold_breach_date: thresholdBreachDate,
      // Peak estimated credit-line draw across the horizon (see the per-day
      // credit_utilization field on `daily` for the full shape) - 0 means the projection
      // never needs it at the configured threshold.
      credit: {
        max_utilization: maxCreditUtilization.toFixed(2),
        max_utilization_date: maxCreditUtilizationDate,
      },
      // Sorted by trigger_date (soonest order to actually PLACE first) rather than
      // payment_date - this is a to-do list ("what do I need to order, and when"), so the
      // decision date belongs at the top, not whichever order happens to debit cash first.
      procurement_orders: procurementOrders.sort((x, y) => x.trigger_date.localeCompare(y.trigger_date) || x.payment_date.localeCompare(y.payment_date)),
    });
  } catch (err) { console.error(err); res.status(500).json({ error: err.message }); }
});

// ─── COMMAND CENTER ──────────────────────────────────────────────────────
// A small, fixed set of headline KPIs for a glanceable "is anything wrong" view - deliberately
// NOT exhaustive (research on NOC/exec dashboards converges on 5-7 headline metrics, cutting
// anything that doesn't drive a decision - a wall of 20 tiles defeats the point). Every number
// is reused from /api/pnl (day granularity, already VAT/FX/COGS-correct) and /api/cashflow via
// an internal self-fetch - same reuse pattern as chat.js and actionBoard.js, never fresh SQL.
//
// Current = the trailing 14 days, summed/rated (never averaged day-by-day - a day with £50 of
// sales shouldn't count as much as a day with £5,000 when rolling a RATE up, so every rate
// tile is sum(numerator)/sum(denominator) across the window, not an average of daily %s).
// Compared against two reference points: the PRIOR 14 days (immediate momentum - "previous
// month" in spirit) and a 90-day baseline (the "previous quarter average" ask), scaled to a
// 14-day-equivalent for £/unit totals so the two periods are comparable. Sparklines plot the
// last 60 days from the same already-fetched series - no extra query - using a 7-day rolling
// window for rate tiles specifically (a single day's margin/TACOS % is noisy enough to obscure
// the trend shape a sparkline exists to show; a raw daily total like revenue isn't).
app.get('/api/command-center', async (req, res) => {
  try {
    const baseUrl = `http://localhost:${PORT}`;
    const ccFmt = (d) => d.toISOString().split('T')[0];
    const ccDaysAgo = (n) => { const d = new Date(); d.setUTCDate(d.getUTCDate() - n); return d; };
    const ccCallInternal = async (path, query = {}) => {
      const qs = new URLSearchParams();
      for (const [k, v] of Object.entries(query)) { if (v !== undefined && v !== null && v !== '') qs.set(k, v); }
      const r = await fetch(`${baseUrl}${path}${qs.toString() ? '?' + qs.toString() : ''}`);
      const d = await r.json();
      if (!r.ok) throw new Error(d.error || `${path} returned ${r.status}`);
      return d;
    };

    const [pnl, cashflow] = await Promise.all([
      ccCallInternal('/api/pnl', { from: ccFmt(ccDaysAgo(89)), to: ccFmt(ccDaysAgo(0)), group: 'day', channel: 'all' }),
      ccCallInternal('/api/cashflow', {}),
    ]);

    const periods = pnl.periods || [];
    const sym = pnl.currency_symbol || cashflow.currency_symbol || '£';
    const n = periods.length;
    const last14 = periods.slice(Math.max(0, n - 14));
    const prior14 = periods.slice(Math.max(0, n - 28), Math.max(0, n - 14));
    const baseline = periods; // up to 90 days
    const baselineDays = baseline.length || 90;

    const ccNum = (v) => { const x = parseFloat(v); return Number.isFinite(x) ? x : 0; };
    const ccSum = (rows, f) => rows.reduce((s, r) => s + f(r), 0);
    const round2 = (v) => Math.round(v * 100) / 100;
    const round1 = (v) => Math.round(v * 10) / 10;
    // % change of cur vs base - null (not 0 or Infinity) when there's no real baseline to
    // compare against yet, so the frontend can show "—" instead of a nonsense number.
    const pctDelta = (cur, base) => (!Number.isFinite(base) || base === 0) ? null : round1((cur - base) / Math.abs(base) * 100);
    // "Bad" direction normalized regardless of whether higher or lower is the good way for
    // this KPI to move, so one threshold table drives severity for every tile.
    const severity = (direction, deltaPct) => {
      if (deltaPct === null) return 'ok';
      const bad = direction === 'higher_better' ? -deltaPct : deltaPct;
      if (bad >= 15) return 'alert';
      if (bad >= 5) return 'watch';
      return 'ok';
    };
    const rollingRateSpark = (numFn, denFn, windowDays) => {
      const pts = [];
      const start = Math.max(0, baseline.length - 60);
      for (let i = start; i < baseline.length; i++) {
        const win = baseline.slice(Math.max(0, i - windowDays + 1), i + 1);
        const den = ccSum(win, denFn);
        pts.push({ date: baseline[i].period, value: den > 0 ? round2(ccSum(win, numFn) / den * 100) : null });
      }
      return pts;
    };

    function sumTile({ id, group, label, unit, direction, valueFn }) {
      const cur = ccSum(last14, valueFn);
      const prior = ccSum(prior14, valueFn);
      const baseEquiv = ccSum(baseline, valueFn) * (14 / baselineDays); // scaled to a 14-day-equivalent total
      const vsPrior = pctDelta(cur, prior);
      return {
        id, group, label, unit, direction, value: round2(cur),
        vs_prior_14d_pct: vsPrior, vs_quarter_avg_pct: pctDelta(cur, baseEquiv),
        severity: severity(direction, vsPrior),
        sparkline: baseline.slice(Math.max(0, baseline.length - 60)).map(r => ({ date: r.period, value: round2(valueFn(r)) })),
      };
    }
    function rateTile({ id, group, label, unit, direction, numFn, denFn }) {
      const rateOf = (rows) => { const d = ccSum(rows, denFn); return d > 0 ? ccSum(rows, numFn) / d * 100 : 0; };
      const cur = rateOf(last14);
      const vsPrior = pctDelta(cur, rateOf(prior14));
      return {
        id, group, label, unit, direction, value: round1(cur),
        vs_prior_14d_pct: vsPrior, vs_quarter_avg_pct: pctDelta(cur, rateOf(baseline)),
        severity: severity(direction, vsPrior),
        sparkline: rollingRateSpark(numFn, denFn, 7),
      };
    }

    const tiles = [
      sumTile({ id: 'net_revenue', group: 'Sales', label: 'Net Revenue', unit: 'currency', direction: 'higher_better',
        valueFn: r => ccNum(r.net_revenue) }),
      sumTile({ id: 'units_sold', group: 'Sales', label: 'Units Sold', unit: 'number', direction: 'higher_better',
        valueFn: r => ccNum(r.units_sold) }),
      rateTile({ id: 'margin_pct', group: 'Profitability', label: 'Gross Margin', unit: 'percent', direction: 'higher_better',
        numFn: r => ccNum(r.gross_margin), denFn: r => ccNum(r.net_sales) }),
      sumTile({ id: 'product_contribution', group: 'Profitability', label: 'Product Contribution', unit: 'currency', direction: 'higher_better',
        valueFn: r => ccNum(r.product_contribution) }),
      rateTile({ id: 'tacos', group: 'Advertising', label: 'TACOS', unit: 'percent', direction: 'lower_better',
        numFn: r => ccNum(r.ppc_cost), denFn: r => ccNum(r.net_sales) }),
      rateTile({ id: 'return_rate', group: 'Quality', label: 'Return Rate', unit: 'percent', direction: 'lower_better',
        numFn: r => ccNum(r.units_refunded), denFn: r => ccNum(r.units_sold) }),
    ];

    // Cash is a point-in-time risk reading (how close to the configured minimum threshold
    // the FORWARD projection gets), not a trailing-14-day rollup - there's no historical daily
    // balance series to sparkline against, so this tile is shaped differently on purpose
    // rather than faking a trend from data that doesn't exist.
    const daysUntilBreach = cashflow.threshold_breach_date
      ? Math.round((new Date(cashflow.threshold_breach_date).getTime() - Date.now()) / 86400000) : null;
    tiles.push({
      id: 'cash_runway', group: 'Cash', label: 'Cash Runway', unit: 'days_until_breach', direction: null,
      value: round2(ccNum(cashflow.min_balance)), threshold: round2(ccNum(cashflow.assumptions?.minimum_cash_threshold)),
      days_until_breach: daysUntilBreach, breach_date: cashflow.threshold_breach_date || null,
      vs_prior_14d_pct: null, vs_quarter_avg_pct: null, sparkline: [],
      severity: daysUntilBreach === null ? 'ok' : daysUntilBreach <= 14 ? 'alert' : daysUntilBreach <= 30 ? 'watch' : 'ok',
    });

    res.json({ currency_symbol: sym, generated_at: new Date().toISOString(), window_days: n, tiles });
  } catch (err) { console.error(err); res.status(500).json({ error: err.message }); }
});

// Money Flow - a single-period running-balance walk from Sales down to Profit, read as a
// margin-health line rather than a stack of bars: Sales -> Discounts -> Returns -> Cost of
// Goods -> Selling Fees -> Marketing -> Storage & OPEX -> Profit (refunds sit early, right
// where they land in /api/pnl's own math; storage/account fees sit last, since OPEX is the
// final bridge to Profit there too - no reordering of the underlying numbers needed, just a
// different presentation of them). Each point also carries the running margin (balance so far
// / gross sales) and a zone - healthy/watch/loss - using the same >=20% / >=0% / <0% bands
// /pages/PnL.js already colors percentage rows with, so a Test Board viewer can watch the
// line go from green to amber to red exactly where the business's own margin would.
// Single internal self-fetch into /api/pnl (same pattern as /api/command-center above) - every
// figure is /api/pnl's own already-reconciled total, so the walk ties out to Profit exactly.
app.get('/api/money-flow', async (req, res) => {
  try {
    const { from, to, channel = 'all' } = req.query;
    if (!from || !to) return res.status(400).json({ error: 'from and to are required' });

    const baseUrl = `http://localhost:${PORT}`;
    const mfCallInternal = async (path, query = {}) => {
      const qs = new URLSearchParams();
      for (const [k, v] of Object.entries(query)) { if (v !== undefined && v !== null && v !== '') qs.set(k, v); }
      const r = await fetch(`${baseUrl}${path}${qs.toString() ? '?' + qs.toString() : ''}`);
      const d = await r.json();
      if (!r.ok) throw new Error(d.error || `${path} returned ${r.status}`);
      return d;
    };

    const pnl = await mfCallInternal('/api/pnl', { from, to, group: 'month', channel });
    const t = pnl.totals || {};
    const mfNum = (v) => { const x = parseFloat(v); return Number.isFinite(x) ? x : 0; };
    const round2 = (v) => Math.round(v * 100) / 100;

    const grossSales = mfNum(t.gross_sales);
    const zoneOf = (marginPct) => marginPct >= 20 ? 'healthy' : marginPct >= 0 ? 'watch' : 'loss';
    const marginPctOf = (value) => grossSales > 0 ? (value / grossSales) * 100 : 0;

    // `delta` is the change FROM the previous point - null for Sales, which seeds the running
    // balance at gross sales rather than being a change from something before it.
    let running = grossSales;
    const point = (id, label, delta) => {
      if (delta !== null) running += delta;
      const marginPct = marginPctOf(running);
      return { id, label, delta: delta === null ? null : round2(delta), value: round2(running), margin_pct: round2(marginPct), zone: zoneOf(marginPct) };
    };

    const points = [
      point('sales', 'Sales', null),
      point('discounts', 'Discounts', mfNum(t.total_discounts)),
      point('returns', 'Returns', mfNum(t.total_refunded)),
      point('cogs', 'Cost of Goods', mfNum(t.cogs?.total)),
      point('fees', 'Selling Fees', mfNum(t.fees?.total)),
      point('marketing', 'Marketing', mfNum(t.ppc_cost)),
      point('opex', 'Storage & OPEX', mfNum(t.opex?.total)),
    ];
    // Profit is /api/pnl's own figure directly (not the running total above) so the line's
    // endpoint always matches the P&L page's bottom line exactly, even to the penny.
    const profit = mfNum(t.profit);
    const profitMarginPct = marginPctOf(profit);
    points.push({ id: 'profit', label: 'Profit', delta: null, value: round2(profit), margin_pct: round2(profitMarginPct), zone: zoneOf(profitMarginPct) });

    res.json({
      currency_symbol: pnl.currency_symbol || '£',
      current: { from, to },
      gross_sales: round2(grossSales),
      points,
    });
  } catch (err) { console.error(err); res.status(500).json({ error: err.message }); }
});

// AI chat assistant - see chat.js for the tool definitions and guardrails. Mounted with its
// own base URL for the internal fetch() calls each read/write tool makes back into this same
// process's routes. Must stay ABOVE the app.get('*', ...) SPA fallback below, same reasoning
// as every other API route in this file.
if (process.env.ANTHROPIC_API_KEY) {
  const { createChatRouter } = require('./chat');
  app.use(createChatRouter({ pool, baseUrl: `http://localhost:${PORT}` }));
} else {
  console.warn('[chat] ANTHROPIC_API_KEY not set - /api/chat routes are disabled');
}

// AI Action Board - daily £-impact-ranked Trello-style board of business issues (TACOS
// blowouts, aged inventory, stock-outs, margin compression, returns, cash runway risk, ...).
// See actionBoard.js for the detectors, scoring, and schema. Independent of the chat
// assistant above (its REST API works with no Anthropic key set) - only the chatbot's
// get_action_board / update_action_board_card / revert_action_board_card tools need one.
{
  const actionBoardBaseUrl = `http://localhost:${PORT}`;
  const { ensureActionBoardSchema, scheduleDailyEvaluation, createActionBoardRouter } = require('./actionBoard');
  ensureActionBoardSchema(pool)
    .then(() => scheduleDailyEvaluation({ pool, baseUrl: actionBoardBaseUrl }))
    .catch((e) => console.error('[action-board] schema migration failed:', e.message));
  app.use(createActionBoardRouter({ pool, baseUrl: actionBoardBaseUrl }));
}

app.get('*', (req, res) => res.sendFile(path.join(__dirname, '../client/build/index.html')));

// ─── FEE ESTIMATE SYNC ────────────────────────────────────────────
// Finds Amazon order lines < 14 days old with no settled fees,
// calls SP-API proxy /estimate-fees, writes estimates with is_estimated_fee=TRUE.
// Real settled fees from Finances API always overwrite estimates.
// ──────────────────────────────────────────────────────────────────────────
const SPAPI_PROXY_URL = process.env.SPAPI_PROXY_URL || 'https://amazon-spapi-proxy-production.up.railway.app';
const SPAPI_PROXY_KEY = process.env.SPAPI_PROXY_KEY;

app.post('/api/sync-fee-estimates', async (req, res) => {
  try {
    const linesResult = await pool.query(`
      SELECT aol.order_item_id, aol.amazon_order_id, aol.sku, aol.asin,
        aol.quantity,
        COALESCE(NULLIF(aol.unit_price, 0), lp.last_price) AS unit_price,
        aol.unit_price_currency
      FROM amazon_order_lines aol
      JOIN amazon_orders ao ON ao.amazon_order_id = aol.amazon_order_id
      LEFT JOIN v_sku_last_price lp ON lp.sku = aol.sku
      WHERE ao.order_date::date >= CURRENT_DATE - 14
        AND ao.status != 'Canceled'
        AND (aol.fee_fba_fulfillment IS NULL OR aol.fee_fba_fulfillment = 0)
        AND (aol.is_estimated_fee IS NULL OR aol.is_estimated_fee = FALSE)
        AND aol.asin IS NOT NULL
        AND COALESCE(NULLIF(aol.unit_price, 0), lp.last_price) > 0
      ORDER BY ao.order_date DESC
    `);
    if (!linesResult.rows.length) {
      return res.json({ ok: true, message: 'No unsettled lines need fee estimates', estimated: 0 });
    }
    // Deduplicate by ASIN+price
    const asinPriceMap = new Map();
    for (const line of linesResult.rows) {
      const key = `${line.asin}::${line.unit_price}`;
      if (!asinPriceMap.has(key)) {
        asinPriceMap.set(key, { asin: line.asin, sku: line.sku, price: line.unit_price, currency: line.unit_price_currency || 'GBP' });
      }
    }
    const uniqueItems = [...asinPriceMap.values()];
    const proxyResp = await fetch(`${SPAPI_PROXY_URL}/estimate-fees`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(SPAPI_PROXY_KEY ? { 'x-api-key': SPAPI_PROXY_KEY } : {}) },
      body: JSON.stringify(uniqueItems),
    });
    if (!proxyResp.ok) {
      const err = await proxyResp.json().catch(() => ({}));
      return res.status(502).json({ ok: false, error: 'Proxy error', details: err });
    }
    const proxyData = await proxyResp.json();
    if (!proxyData.ok) return res.status(502).json({ ok: false, error: proxyData.error });
    const feeMap = new Map();
    for (const r of proxyData.results || []) {
      if (r.status === 'Success') feeMap.set(`${r.asin}::${r.price}`, r);
    }
    let estimated = 0;
    for (const line of linesResult.rows) {
      const key = `${line.asin}::${line.unit_price}`;
      const fees = feeMap.get(key);
      if (!fees) continue;
      const qty = parseInt(line.quantity || 1);
      await pool.query(`
        UPDATE amazon_order_lines SET
          fee_fba_fulfillment  = $1,
          fee_commission       = $2,
          fee_digital_services = $3,
          fee_fixed_closing    = $4,
          is_estimated_fee     = TRUE,
          synced_at            = NOW()
        WHERE order_item_id = $5
          AND (fee_fba_fulfillment IS NULL OR fee_fba_fulfillment = 0)
      `, [
        (fees.fbaFee * qty).toFixed(2),
        (fees.referralFee * qty).toFixed(2),
        (fees.digitalServicesFee * qty).toFixed(2),
        ((fees.closingFee || 0) * qty).toFixed(2),
        line.order_item_id,
      ]);
      estimated++;
    }
    res.json({ ok: true, estimated, uniqueAsins: uniqueItems.length, total: linesResult.rows.length });
  } catch (err) {
    console.error('[fee-estimates]', err.message);
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.listen(PORT, () => console.log(`Server running on port ${PORT}`));
