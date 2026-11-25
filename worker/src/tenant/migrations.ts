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
];
