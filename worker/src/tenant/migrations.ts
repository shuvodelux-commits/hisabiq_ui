export interface TenantMigration {
  readonly version: number;
  readonly name: string;
  readonly statements: readonly string[];
}

export const TENANT_MIGRATIONS: readonly TenantMigration[] = [
  {
    version: 1,
    name: '0001_spike_init',
    statements: [
      `CREATE TABLE IF NOT EXISTS schema_migrations (
        version INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        applied_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS tenant_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS products (
        id TEXT PRIMARY KEY,
        sku TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        stock_qty_milli INTEGER NOT NULL CHECK (stock_qty_milli >= 0),
        unit_cost_subminor INTEGER NOT NULL CHECK (unit_cost_subminor >= 0),
        unit_price_minor INTEGER NOT NULL CHECK (unit_price_minor >= 0)
      )`,
      `CREATE TABLE IF NOT EXISTS sales (
        id TEXT PRIMARY KEY,
        invoice_no TEXT NOT NULL UNIQUE,
        business_date TEXT NOT NULL,
        customer_id TEXT,
        subtotal_minor INTEGER NOT NULL CHECK (subtotal_minor >= 0),
        paid_minor INTEGER NOT NULL CHECK (paid_minor >= 0),
        due_minor INTEGER NOT NULL CHECK (due_minor >= 0),
        status TEXT NOT NULL,
        created_at TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS idx_sales_business_date ON sales(business_date)`,
      `CREATE TABLE IF NOT EXISTS sale_lines (
        id TEXT PRIMARY KEY,
        sale_id TEXT NOT NULL,
        line_no INTEGER NOT NULL,
        product_id TEXT NOT NULL,
        qty_milli INTEGER NOT NULL CHECK (qty_milli > 0),
        unit_price_minor INTEGER NOT NULL CHECK (unit_price_minor >= 0),
        line_total_minor INTEGER NOT NULL CHECK (line_total_minor >= 0),
        unit_cost_subminor INTEGER NOT NULL CHECK (unit_cost_subminor >= 0),
        FOREIGN KEY (sale_id) REFERENCES sales(id),
        FOREIGN KEY (product_id) REFERENCES products(id)
      )`,
      `CREATE INDEX IF NOT EXISTS idx_sale_lines_sale_id ON sale_lines(sale_id)`,
      `CREATE TABLE IF NOT EXISTS journal_entries (
        id TEXT PRIMARY KEY,
        source_type TEXT NOT NULL,
        source_id TEXT NOT NULL,
        business_date TEXT NOT NULL,
        created_at TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS idx_journal_entries_source ON journal_entries(source_type, source_id)`,
      `CREATE TABLE IF NOT EXISTS journal_lines (
        id TEXT PRIMARY KEY,
        entry_id TEXT NOT NULL,
        account_code TEXT NOT NULL,
        amount_signed_minor INTEGER NOT NULL,
        FOREIGN KEY (entry_id) REFERENCES journal_entries(id)
      )`,
      `CREATE INDEX IF NOT EXISTS idx_journal_lines_entry_id ON journal_lines(entry_id)`,
      `CREATE TABLE IF NOT EXISTS stock_movements (
        id TEXT PRIMARY KEY,
        product_id TEXT NOT NULL,
        source_type TEXT NOT NULL,
        source_id TEXT NOT NULL,
        qty_delta_milli INTEGER NOT NULL,
        unit_cost_subminor INTEGER NOT NULL CHECK (unit_cost_subminor >= 0),
        created_at TEXT NOT NULL,
        FOREIGN KEY (product_id) REFERENCES products(id)
      )`,
      `CREATE INDEX IF NOT EXISTS idx_stock_movements_product_id ON stock_movements(product_id)`,
      `CREATE TABLE IF NOT EXISTS audit_events (
        id TEXT PRIMARY KEY,
        event_type TEXT NOT NULL,
        source_id TEXT NOT NULL,
        actor_id TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS outbox_events (
        id TEXT PRIMARY KEY,
        topic TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS idempotency_keys (
        operation_id TEXT PRIMARY KEY,
        request_hash TEXT NOT NULL,
        status_code INTEGER NOT NULL,
        response_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      )`,
    ],
  },
  {
    version: 2,
    name: '0002_foundation_auth_coa',
    statements: [
      `CREATE TABLE IF NOT EXISTS business_settings (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS roles (
        id TEXT PRIMARY KEY,
        code TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        is_system INTEGER NOT NULL DEFAULT 0 CHECK (is_system IN (0, 1)),
        created_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS role_permissions (
        role_id TEXT NOT NULL,
        permission_code TEXT NOT NULL,
        PRIMARY KEY (role_id, permission_code),
        FOREIGN KEY (role_id) REFERENCES roles(id)
      )`,
      `CREATE TABLE IF NOT EXISTS tenant_users (
        user_id TEXT PRIMARY KEY,
        username TEXT NOT NULL,
        display_name TEXT NOT NULL,
        role_id TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'DISABLED')),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY (role_id) REFERENCES roles(id)
      )`,
      `CREATE TABLE IF NOT EXISTS accounts_gl (
        code TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('ASSET', 'LIABILITY', 'EQUITY', 'REVENUE', 'EXPENSE')),
        normal_side TEXT NOT NULL CHECK (normal_side IN ('DEBIT', 'CREDIT')),
        is_system INTEGER NOT NULL DEFAULT 1 CHECK (is_system IN (0, 1))
      )`,
      `CREATE TABLE IF NOT EXISTS money_accounts (
        id TEXT PRIMARY KEY,
        code TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        type TEXT NOT NULL CHECK (type IN ('CASH', 'BANK', 'MFS')),
        gl_account_code TEXT NOT NULL,
        is_default INTEGER NOT NULL DEFAULT 0 CHECK (is_default IN (0, 1)),
        status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'INACTIVE')),
        created_at TEXT NOT NULL,
        FOREIGN KEY (gl_account_code) REFERENCES accounts_gl(code)
      )`,
    ],
  },
  {
    version: 3,
    name: '0003_settings_roles_invoice',
    statements: [
      `ALTER TABLE roles ADD COLUMN cash_refund_per_return_minor INTEGER`,
      `ALTER TABLE roles ADD COLUMN cash_refund_per_day_minor INTEGER`,
      `UPDATE roles
       SET cash_refund_per_return_minor = 0,
           cash_refund_per_day_minor = 0
       WHERE code NOT IN ('owner', 'manager')
         AND cash_refund_per_return_minor IS NULL`,
      `ALTER TABLE tenant_users ADD COLUMN email TEXT`,
      `ALTER TABLE tenant_users ADD COLUMN phone TEXT`,
      `CREATE TABLE IF NOT EXISTS invoice_settings (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        settings_json TEXT NOT NULL,
        logo_r2_key TEXT,
        logo_mime TEXT,
        logo_size INTEGER,
        updated_at TEXT NOT NULL
      )`,
    ],
  },
  {
    version: 4,
    name: '0004_catalog_products_inventory',
    statements: [
      `INSERT OR IGNORE INTO accounts_gl (code, name, kind, normal_side, is_system)
       VALUES ('INVENTORY_ADJUSTMENT', 'Inventory Adjustment Gain/Loss', 'EXPENSE', 'DEBIT', 1)`,
      `CREATE TABLE IF NOT EXISTS locations (
        id TEXT PRIMARY KEY,
        code TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        is_default INTEGER NOT NULL DEFAULT 0 CHECK (is_default IN (0, 1)),
        status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'INACTIVE')),
        created_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS units (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        name_norm TEXT NOT NULL,
        name_bn TEXT,
        symbol TEXT,
        state TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (state IN ('ACTIVE', 'INACTIVE', 'ARCHIVED')),
        archived_at TEXT,
        version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `CREATE UNIQUE INDEX IF NOT EXISTS idx_units_active_name ON units(name_norm) WHERE state != 'ARCHIVED'`,
      `CREATE TABLE IF NOT EXISTS brands (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        name_norm TEXT NOT NULL,
        name_bn TEXT,
        state TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (state IN ('ACTIVE', 'INACTIVE', 'ARCHIVED')),
        archived_at TEXT,
        version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `CREATE UNIQUE INDEX IF NOT EXISTS idx_brands_active_name ON brands(name_norm) WHERE state != 'ARCHIVED'`,
      `CREATE TABLE IF NOT EXISTS categories (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        name_norm TEXT NOT NULL,
        name_bn TEXT,
        parent_id TEXT,
        state TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (state IN ('ACTIVE', 'INACTIVE', 'ARCHIVED')),
        archived_at TEXT,
        version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `CREATE UNIQUE INDEX IF NOT EXISTS idx_categories_active_name ON categories(name_norm, COALESCE(parent_id, '')) WHERE state != 'ARCHIVED'`,
      `CREATE INDEX IF NOT EXISTS idx_categories_parent_id ON categories(parent_id)`,
      // Safely rebuild products + sale_lines + stock_movements so sku is nullable, negative stock is controlled by setting,
      // and all Phase 0 spike columns remain 100% compatible.
      `CREATE TABLE products_v4 (
        id TEXT PRIMARY KEY,
        sku TEXT,
        name TEXT NOT NULL,
        name_bn TEXT,
        stock_qty_milli INTEGER NOT NULL DEFAULT 0,
        unit_cost_subminor INTEGER NOT NULL DEFAULT 0 CHECK (unit_cost_subminor >= 0),
        unit_price_minor INTEGER NOT NULL DEFAULT 0 CHECK (unit_price_minor >= 0),
        purchase_price_minor INTEGER NOT NULL DEFAULT 0 CHECK (purchase_price_minor >= 0),
        brand_id TEXT,
        category_id TEXT,
        base_unit_id TEXT,
        barcode TEXT,
        description TEXT,
        product_type TEXT NOT NULL DEFAULT 'STANDARD',
        status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'INACTIVE')),
        min_stock_milli INTEGER NOT NULL DEFAULT 0 CHECK (min_stock_milli >= 0),
        default_discount_type TEXT CHECK (default_discount_type IS NULL OR default_discount_type IN ('FIXED_AMOUNT', 'PERCENTAGE')),
        default_discount_value INTEGER CHECK (default_discount_value IS NULL OR default_discount_value >= 0),
        offer_enabled INTEGER NOT NULL DEFAULT 0 CHECK (offer_enabled IN (0, 1)),
        offer_price_minor INTEGER CHECK (offer_price_minor IS NULL OR offer_price_minor >= 0),
        offer_start_date TEXT,
        offer_end_date TEXT,
        tracks_expiry INTEGER NOT NULL DEFAULT 0 CHECK (tracks_expiry IN (0, 1)),
        tracks_serial INTEGER NOT NULL DEFAULT 0 CHECK (tracks_serial IN (0, 1)),
        conversion_unit_id TEXT,
        conversion_factor_milli INTEGER CHECK (conversion_factor_milli IS NULL OR conversion_factor_milli > 0),
        usual_supplier_id TEXT,
        min_order_milli INTEGER CHECK (min_order_milli IS NULL OR min_order_milli > 0),
        warranty_months INTEGER CHECK (warranty_months IS NULL OR warranty_months > 0),
        supplier_warranty_months INTEGER CHECK (supplier_warranty_months IS NULL OR supplier_warranty_months > 0),
        image_r2_key TEXT,
        image_mime TEXT,
        image_size INTEGER,
        version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
        created_at TEXT NOT NULL DEFAULT '',
        updated_at TEXT NOT NULL DEFAULT '',
        deleted_at TEXT
      )`,
      `INSERT INTO products_v4 (id, sku, name, stock_qty_milli, unit_cost_subminor, unit_price_minor, purchase_price_minor)
       SELECT id, sku, name, stock_qty_milli, unit_cost_subminor, unit_price_minor, (unit_cost_subminor + 50) / 100
       FROM products`,
      `CREATE TABLE sale_lines_v4 (
        id TEXT PRIMARY KEY,
        sale_id TEXT NOT NULL,
        line_no INTEGER NOT NULL,
        product_id TEXT NOT NULL,
        qty_milli INTEGER NOT NULL CHECK (qty_milli > 0),
        unit_price_minor INTEGER NOT NULL CHECK (unit_price_minor >= 0),
        line_total_minor INTEGER NOT NULL CHECK (line_total_minor >= 0),
        unit_cost_subminor INTEGER NOT NULL CHECK (unit_cost_subminor >= 0),
        FOREIGN KEY (sale_id) REFERENCES sales(id),
        FOREIGN KEY (product_id) REFERENCES products_v4(id)
      )`,
      `INSERT INTO sale_lines_v4 SELECT * FROM sale_lines`,
      `CREATE TABLE stock_movements_v4 (
        id TEXT PRIMARY KEY,
        product_id TEXT NOT NULL,
        source_type TEXT NOT NULL,
        source_id TEXT NOT NULL,
        qty_delta_milli INTEGER NOT NULL,
        unit_cost_subminor INTEGER NOT NULL CHECK (unit_cost_subminor >= 0),
        created_at TEXT NOT NULL,
        location_id TEXT,
        lot_id TEXT,
        direction TEXT CHECK (direction IS NULL OR direction IN ('IN', 'OUT')),
        source_number TEXT,
        business_date TEXT,
        FOREIGN KEY (product_id) REFERENCES products_v4(id)
      )`,
      `INSERT INTO stock_movements_v4 (id, product_id, source_type, source_id, qty_delta_milli, unit_cost_subminor, created_at)
       SELECT id, product_id, source_type, source_id, qty_delta_milli, unit_cost_subminor, created_at FROM stock_movements`,
      `DROP TABLE sale_lines`,
      `DROP TABLE stock_movements`,
      `DROP TABLE products`,
      `ALTER TABLE products_v4 RENAME TO products`,
      `ALTER TABLE sale_lines_v4 RENAME TO sale_lines`,
      `ALTER TABLE stock_movements_v4 RENAME TO stock_movements`,
      `CREATE INDEX IF NOT EXISTS idx_sale_lines_sale_id ON sale_lines(sale_id)`,
      `CREATE INDEX IF NOT EXISTS idx_stock_movements_product_id ON stock_movements(product_id)`,
      `CREATE INDEX IF NOT EXISTS idx_stock_movements_date ON stock_movements(business_date, id)`,
      `CREATE UNIQUE INDEX IF NOT EXISTS idx_products_sku_unique ON products(LOWER(sku)) WHERE sku IS NOT NULL AND deleted_at IS NULL`,
      `CREATE UNIQUE INDEX IF NOT EXISTS idx_products_barcode_unique ON products(LOWER(barcode)) WHERE barcode IS NOT NULL AND deleted_at IS NULL`,
      `CREATE INDEX IF NOT EXISTS idx_products_category_id ON products(category_id)`,
      `CREATE INDEX IF NOT EXISTS idx_products_brand_id ON products(brand_id)`,
      `CREATE INDEX IF NOT EXISTS idx_products_base_unit_id ON products(base_unit_id)`,
      `CREATE INDEX IF NOT EXISTS idx_products_status ON products(status) WHERE deleted_at IS NULL`,
      `CREATE TABLE IF NOT EXISTS product_unit_profiles (
        id TEXT PRIMARY KEY,
        product_id TEXT NOT NULL,
        unit_id TEXT NOT NULL,
        level INTEGER NOT NULL CHECK (level >= 0),
        conversion_to_base_milli INTEGER NOT NULL CHECK (conversion_to_base_milli > 0),
        selling_price_minor INTEGER NOT NULL CHECK (selling_price_minor >= 0),
        purchase_price_minor INTEGER NOT NULL CHECK (purchase_price_minor >= 0),
        barcode TEXT,
        is_default_sale INTEGER NOT NULL DEFAULT 0 CHECK (is_default_sale IN (0, 1)),
        is_default_purchase INTEGER NOT NULL DEFAULT 0 CHECK (is_default_purchase IN (0, 1)),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY (product_id) REFERENCES products(id),
        FOREIGN KEY (unit_id) REFERENCES units(id),
        UNIQUE (product_id, unit_id),
        UNIQUE (product_id, level)
      )`,
      `CREATE INDEX IF NOT EXISTS idx_product_unit_profiles_product ON product_unit_profiles(product_id, level)`,
      `CREATE INDEX IF NOT EXISTS idx_product_unit_profiles_unit ON product_unit_profiles(unit_id)`,
      `CREATE UNIQUE INDEX IF NOT EXISTS idx_product_unit_profiles_barcode ON product_unit_profiles(LOWER(barcode)) WHERE barcode IS NOT NULL`,
      `CREATE TABLE IF NOT EXISTS stock_lots (
        id TEXT PRIMARY KEY,
        product_id TEXT NOT NULL,
        location_id TEXT NOT NULL,
        owner_type TEXT NOT NULL DEFAULT 'OWNED' CHECK (owner_type IN ('OWNED', 'VENDOR')),
        source_type TEXT NOT NULL,
        source_id TEXT NOT NULL,
        source_number TEXT NOT NULL,
        qty_received_milli INTEGER NOT NULL CHECK (qty_received_milli > 0),
        qty_remaining_milli INTEGER NOT NULL CHECK (qty_remaining_milli >= 0),
        purchase_unit_cost_subminor INTEGER NOT NULL DEFAULT 0 CHECK (purchase_unit_cost_subminor >= 0),
        actual_unit_cost_subminor INTEGER NOT NULL DEFAULT 0 CHECK (actual_unit_cost_subminor >= 0),
        landed_cost_total_minor INTEGER NOT NULL DEFAULT 0 CHECK (landed_cost_total_minor >= 0),
        expiry_date TEXT,
        status TEXT NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'CLOSED')),
        business_date TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY (product_id) REFERENCES products(id),
        FOREIGN KEY (location_id) REFERENCES locations(id)
      )`,
      `CREATE INDEX IF NOT EXISTS idx_stock_lots_fifo ON stock_lots(product_id, status, business_date, id)`,
      `CREATE INDEX IF NOT EXISTS idx_stock_lots_expiry ON stock_lots(status, expiry_date)`,
      `CREATE TABLE IF NOT EXISTS product_serials (
        id TEXT PRIMARY KEY,
        product_id TEXT NOT NULL,
        lot_id TEXT,
        serial_number TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'IN_STOCK' CHECK (status IN ('IN_STOCK', 'SOLD', 'RETURNED', 'VOID')),
        warranty_months INTEGER CHECK (warranty_months IS NULL OR warranty_months > 0),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY (product_id) REFERENCES products(id),
        UNIQUE (product_id, serial_number)
      )`,
      `CREATE TABLE IF NOT EXISTS inventory_adjustments (
        id TEXT PRIMARY KEY,
        number TEXT NOT NULL UNIQUE,
        product_id TEXT NOT NULL,
        location_id TEXT NOT NULL,
        qty_delta_milli INTEGER NOT NULL CHECK (qty_delta_milli != 0),
        direction TEXT NOT NULL CHECK (direction IN ('IN', 'OUT')),
        qty_milli INTEGER NOT NULL CHECK (qty_milli > 0),
        reason TEXT NOT NULL CHECK (reason IN ('DAMAGE', 'RECOUNT', 'THEFT_LOSS', 'OTHER')),
        note TEXT,
        value_minor INTEGER NOT NULL DEFAULT 0 CHECK (value_minor >= 0),
        business_date TEXT NOT NULL,
        created_by_id TEXT NOT NULL,
        created_by_name TEXT NOT NULL,
        created_at TEXT NOT NULL,
        FOREIGN KEY (product_id) REFERENCES products(id),
        FOREIGN KEY (location_id) REFERENCES locations(id)
      )`,
      `CREATE INDEX IF NOT EXISTS idx_inventory_adjustments_product ON inventory_adjustments(product_id, business_date)`,
      `INSERT OR IGNORE INTO tenant_meta (key, value) VALUES ('adj_seq', '0')`,
      `INSERT OR IGNORE INTO tenant_meta (key, value) VALUES ('barcode_seq', '100000')`,
    ],
  },
];
