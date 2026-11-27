/**
 * Idempotent schema patches applied on server start (and before developer store APIs).
 * Split statements so Supabase pooler / node-pg handle DDL reliably.
 */
async function applyBusinessTypePatch(pool) {
  if (!pool) return;

  const steps = [
    {
      sql: `ALTER TABLE businesses ADD COLUMN IF NOT EXISTS business_type TEXT DEFAULT 'supermarket'`,
      ignore: ['42701'],
    },
    {
      sql: `UPDATE businesses SET business_type = 'supermarket' WHERE business_type IS NULL OR trim(business_type) = ''`,
      ignore: [],
    },
    {
      sql: `ALTER TABLE businesses ALTER COLUMN business_type SET DEFAULT 'supermarket'`,
      ignore: [],
    },
  ];

  for (const { sql, ignore } of steps) {
    try {
      await pool.query(sql);
    } catch (e) {
      if (ignore.includes(e.code)) continue;
      console.warn('[schema] business_type step:', e.message);
    }
  }

  try {
    await pool.query(`ALTER TABLE businesses ALTER COLUMN business_type SET NOT NULL`);
  } catch (e) {
    if (e.code !== '23502') {
      console.warn('[schema] business_type NOT NULL:', e.message);
    }
  }

  try {
    await pool.query(`ALTER TABLE businesses DROP CONSTRAINT IF EXISTS businesses_business_type_check`);
    await pool.query(`
      ALTER TABLE businesses
      ADD CONSTRAINT businesses_business_type_check
      CHECK (business_type IN ('supermarket', 'clinic'))
    `);
  } catch (e) {
    if (e.code !== '42710') {
      console.warn('[schema] business_type check constraint:', e.message);
    }
  }
}

async function applyCreditSalesPatch(pool) {
  if (!pool) return;

  const columnSteps = [
    `ALTER TABLE customers ADD COLUMN IF NOT EXISTS credit_limit DOUBLE PRECISION DEFAULT 0`,
    `ALTER TABLE customers ADD COLUMN IF NOT EXISTS credit_balance DOUBLE PRECISION DEFAULT 0`,
    `ALTER TABLE customers ADD COLUMN IF NOT EXISTS credit_enabled INTEGER DEFAULT 0`,
    `ALTER TABLE sales ADD COLUMN IF NOT EXISTS sale_type TEXT DEFAULT 'retail'`,
    `ALTER TABLE sales ADD COLUMN IF NOT EXISTS payment_status TEXT DEFAULT 'paid'`,
    `ALTER TABLE sales ADD COLUMN IF NOT EXISTS balance_due DOUBLE PRECISION DEFAULT 0`,
    `ALTER TABLE sales ADD COLUMN IF NOT EXISTS credit_due_date TEXT`,
    `ALTER TABLE sale_items ADD COLUMN IF NOT EXISTS is_wholesale INTEGER DEFAULT 0`,
  ];

  for (const sql of columnSteps) {
    try {
      await pool.query(sql);
    } catch (e) {
      if (e.code !== '42701') console.warn('[schema] credit column:', e.message);
    }
  }

  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS customer_payments (
        id TEXT PRIMARY KEY,
        customer_id TEXT NOT NULL REFERENCES customers(id),
        sale_id TEXT REFERENCES sales(id),
        amount DOUBLE PRECISION NOT NULL CHECK (amount > 0),
        payment_method TEXT NOT NULL DEFAULT 'cash'
          CHECK (payment_method IN ('cash', 'mtn_momo', 'airtel_money', 'bank', 'other')),
        payment_reference TEXT,
        notes TEXT,
        recorded_by TEXT NOT NULL REFERENCES users(id),
        business_id TEXT REFERENCES businesses(id),
        created_at TIMESTAMPTZ DEFAULT NOW(),
        sync_status TEXT DEFAULT 'pending'
      )
    `);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS cart_audit_log (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id),
        action TEXT NOT NULL,
        product_name TEXT,
        quantity DOUBLE PRECISION,
        line_amount DOUBLE PRECISION,
        cart_total DOUBLE PRECISION,
        meta TEXT DEFAULT '{}',
        business_id TEXT REFERENCES businesses(id),
        created_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);
  } catch (e) {
    console.warn('[schema] credit tables:', e.message);
  }

  try {
    await pool.query(`ALTER TABLE sales DROP CONSTRAINT IF EXISTS sales_payment_method_check`);
    await pool.query(`
      ALTER TABLE sales
      ADD CONSTRAINT sales_payment_method_check
      CHECK (payment_method IN ('cash', 'mtn_momo', 'airtel_money', 'mixed', 'credit', 'pesapal'))
    `);
  } catch (e) {
    if (e.code !== '42710') console.warn('[schema] sales payment_method check:', e.message);
  }

  try {
    await pool.query(`ALTER TABLE sales DROP CONSTRAINT IF EXISTS sales_payment_status_check`);
    await pool.query(`
      ALTER TABLE sales
      ADD CONSTRAINT sales_payment_status_check
      CHECK (payment_status IN ('paid', 'partial', 'credit'))
    `);
  } catch (e) {
    if (e.code !== '42710') console.warn('[schema] sales payment_status check:', e.message);
  }

  try {
    await pool.query(`ALTER TABLE sales DROP CONSTRAINT IF EXISTS sales_sale_type_check`);
    await pool.query(`
      ALTER TABLE sales
      ADD CONSTRAINT sales_sale_type_check
      CHECK (sale_type IN ('retail', 'wholesale'))
    `);
  } catch (e) {
    if (e.code !== '42710') console.warn('[schema] sales sale_type check:', e.message);
  }
}

async function applyTenantIsolationPatch(pool) {
  if (!pool) return;

  const tenantTables = ['products', 'suppliers', 'customers', 'sales'];

  for (const table of tenantTables) {
    try {
      await pool.query(`
        UPDATE ${table}
        SET deleted_at = COALESCE(deleted_at, NOW())
        WHERE business_id IS NULL AND deleted_at IS NULL
      `);
    } catch (e) {
      console.warn(`[schema] orphan ${table} cleanup:`, e.message);
    }

    try {
      await pool.query(`ALTER TABLE ${table} ALTER COLUMN business_id SET NOT NULL`);
    } catch (e) {
      if (e.code !== '23502') {
        console.warn(`[schema] ${table}.business_id NOT NULL:`, e.message);
      }
    }
  }

  const indexSteps = [
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_products_tenant_barcode
      ON products (business_id, lower(trim(barcode)))
      WHERE barcode IS NOT NULL AND trim(barcode) <> '' AND deleted_at IS NULL`,
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_products_tenant_sku
      ON products (business_id, lower(trim(sku)))
      WHERE sku IS NOT NULL AND trim(sku) <> '' AND deleted_at IS NULL`,
    `CREATE INDEX IF NOT EXISTS idx_suppliers_business ON suppliers (business_id)`,
    `CREATE INDEX IF NOT EXISTS idx_customers_business ON customers (business_id)`,
  ];

  for (const sql of indexSteps) {
    try {
      await pool.query(sql);
    } catch (e) {
      console.warn('[schema] tenant index:', e.message);
    }
  }
}

async function applyWholesalePricePatch(pool) {
  if (!pool) return;
  try {
    await pool.query(`ALTER TABLE products ADD COLUMN IF NOT EXISTS wholesale_price DOUBLE PRECISION`);
  } catch (e) {
    if (e.code !== '42701') console.warn('[schema] wholesale_price column:', e.message);
  }
}

/** Daily expenses: cash_out (reduces till cash) vs stock_usage (reduces inventory only). */
async function applyExpensesEnhancementPatch(pool) {
  if (!pool) return;

  const columnSteps = [
    `ALTER TABLE expenses ADD COLUMN IF NOT EXISTS expense_type TEXT DEFAULT 'cash_out'`,
    `ALTER TABLE expenses ADD COLUMN IF NOT EXISTS product_id TEXT REFERENCES products(id)`,
    `ALTER TABLE expenses ADD COLUMN IF NOT EXISTS quantity DOUBLE PRECISION`,
    `ALTER TABLE expenses ADD COLUMN IF NOT EXISTS stock_adjustment_id TEXT`,
  ];

  for (const sql of columnSteps) {
    try {
      await pool.query(sql);
    } catch (e) {
      if (e.code !== '42701') console.warn('[schema] expenses enhancement column:', e.message);
    }
  }

  try {
    await pool.query(`
      UPDATE expenses SET expense_type = 'cash_out'
      WHERE expense_type IS NULL OR trim(expense_type) = ''
    `);
  } catch (e) {
    console.warn('[schema] expenses expense_type backfill:', e.message);
  }

  try {
    await pool.query(`ALTER TABLE stock_adjustments DROP CONSTRAINT IF EXISTS stock_adjustments_adjustment_type_check`);
    await pool.query(`
      ALTER TABLE stock_adjustments
      ADD CONSTRAINT stock_adjustments_adjustment_type_check
      CHECK (adjustment_type IN ('restock', 'damage', 'return', 'correction', 'opening', 'usage'))
    `);
  } catch (e) {
    if (e.code !== '42710') console.warn('[schema] stock_adjustments usage type:', e.message);
  }
}

/**
 * Airtime is a third drawer beside cash and MoMo float.
 * Additive columns only — existing session and transaction rows keep their
 * stored cash_delta / float_delta. New columns default to 0.
 */
async function applyAgentAirtimeFloatPatch(pool) {
  if (!pool) return;

  const columnSteps = [
    `ALTER TABLE agent_float_sessions ADD COLUMN IF NOT EXISTS opening_airtime DOUBLE PRECISION NOT NULL DEFAULT 0`,
    `ALTER TABLE agent_float_sessions ADD COLUMN IF NOT EXISTS closing_airtime_actual DOUBLE PRECISION`,
    `ALTER TABLE agent_float_sessions ADD COLUMN IF NOT EXISTS airtime_variance DOUBLE PRECISION DEFAULT 0`,
    `ALTER TABLE agent_transactions ADD COLUMN IF NOT EXISTS airtime_delta DOUBLE PRECISION NOT NULL DEFAULT 0`,
  ];

  for (const sql of columnSteps) {
    try {
      await pool.query(sql);
    } catch (e) {
      if (e.code !== '42701') console.warn('[schema] agent airtime float column:', e.message);
    }
  }
}

/**
 * Gift draw is off until an admin/manager saves a campaign.
 * New tables only — existing sales, stock, and customers are not rewritten.
 */
async function applyDrawCampaignPatch(pool) {
  if (!pool) return;

  const steps = [
    `CREATE TABLE IF NOT EXISTS draw_campaigns (
        id TEXT PRIMARY KEY,
        business_id TEXT NOT NULL REFERENCES businesses(id),
        enabled INTEGER NOT NULL DEFAULT 0,
        title TEXT NOT NULL DEFAULT 'End of year gift draw',
        reason TEXT NOT NULL DEFAULT '',
        min_amount DOUBLE PRECISION NOT NULL DEFAULT 5000,
        gifts TEXT NOT NULL DEFAULT '[]',
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW()
      )`,
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_draw_campaigns_business
      ON draw_campaigns (business_id)`,
    `CREATE TABLE IF NOT EXISTS draw_entries (
        id TEXT PRIMARY KEY,
        business_id TEXT NOT NULL REFERENCES businesses(id),
        campaign_id TEXT NOT NULL REFERENCES draw_campaigns(id),
        sale_id TEXT REFERENCES sales(id),
        customer_name TEXT NOT NULL,
        customer_token TEXT NOT NULL,
        amount DOUBLE PRECISION NOT NULL,
        recorded_by TEXT REFERENCES users(id),
        voided INTEGER NOT NULL DEFAULT 0,
        created_at TIMESTAMPTZ DEFAULT NOW()
      )`,
    `CREATE INDEX IF NOT EXISTS idx_draw_entries_token
      ON draw_entries (business_id, campaign_id, customer_token)
      WHERE voided = 0`,
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_draw_entries_sale
      ON draw_entries (sale_id)
      WHERE sale_id IS NOT NULL`,
  ];

  for (const sql of steps) {
    try {
      await pool.query(sql);
    } catch (e) {
      console.warn('[schema] draw campaign:', e.message);
    }
  }
}

/** First sign-in of the day for cashiers. No clock-out column. */
async function applyCashierAttendancePatch(pool) {
  if (!pool) return;

  const steps = [
    `CREATE TABLE IF NOT EXISTS cashier_attendance (
        id TEXT PRIMARY KEY,
        business_id TEXT NOT NULL REFERENCES businesses(id),
        user_id TEXT NOT NULL REFERENCES users(id),
        work_date TEXT NOT NULL,
        reported_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`,
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_cashier_attendance_day
      ON cashier_attendance (business_id, user_id, work_date)`,
  ];

  for (const sql of steps) {
    try {
      await pool.query(sql);
    } catch (e) {
      console.warn('[schema] cashier attendance:', e.message);
    }
  }
}

/**
 * MTN and Airtel are separate lines. New columns only.
 * Existing opening_cash, opening_float, and transaction deltas are not rewritten.
 * float_lines_split stays 0 on rows already in use until a supervisor assigns the lines.
 */
async function applyAgentNetworkFloatPatch(pool) {
  if (!pool) return;

  const columnSteps = [
    `ALTER TABLE agent_float_sessions ADD COLUMN IF NOT EXISTS opening_float_mtn DOUBLE PRECISION NOT NULL DEFAULT 0`,
    `ALTER TABLE agent_float_sessions ADD COLUMN IF NOT EXISTS opening_float_airtel DOUBLE PRECISION NOT NULL DEFAULT 0`,
    `ALTER TABLE agent_float_sessions ADD COLUMN IF NOT EXISTS float_lines_split INTEGER NOT NULL DEFAULT 0`,
    `ALTER TABLE agent_float_sessions ADD COLUMN IF NOT EXISTS closing_float_mtn_actual DOUBLE PRECISION`,
    `ALTER TABLE agent_float_sessions ADD COLUMN IF NOT EXISTS closing_float_airtel_actual DOUBLE PRECISION`,
    `ALTER TABLE agent_float_sessions ADD COLUMN IF NOT EXISTS float_mtn_variance DOUBLE PRECISION DEFAULT 0`,
    `ALTER TABLE agent_float_sessions ADD COLUMN IF NOT EXISTS float_airtel_variance DOUBLE PRECISION DEFAULT 0`,
  ];

  for (const sql of columnSteps) {
    try {
      await pool.query(sql);
    } catch (e) {
      if (e.code !== '42701') console.warn('[schema] agent network float column:', e.message);
    }
  }
}

async function applyAllSchemaPatches(pool) {
  await applyBusinessTypePatch(pool);
  await applyCreditSalesPatch(pool);
  await applyTenantIsolationPatch(pool);
  await applyWholesalePricePatch(pool);
  await applyExpensesEnhancementPatch(pool);
  await applyAgentAirtimeFloatPatch(pool);
  await applyAgentNetworkFloatPatch(pool);
  await applyDrawCampaignPatch(pool);
  await applyCashierAttendancePatch(pool);
}

module.exports = {
  applyBusinessTypePatch,
  applyCreditSalesPatch,
  applyTenantIsolationPatch,
  applyWholesalePricePatch,
  applyExpensesEnhancementPatch,
  applyAgentAirtimeFloatPatch,
  applyAgentNetworkFloatPatch,
  applyDrawCampaignPatch,
  applyCashierAttendancePatch,
  applyAllSchemaPatches,
};
