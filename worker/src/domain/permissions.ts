/**
 * Canonical HisabIQ RBAC permission codes and default Bangladeshi Chart of Accounts.
 * Permission strings match src/settings/rbac.ts and all src/integration/* adapters verbatim.
 */
export const ALL_PERMISSIONS = [
  // Settings & Audit
  'settings.setting.view',
  'settings.setting.edit',
  'settings.module.toggle',
  'audit.event.view',
  // People & Roles
  'user.account.view',
  'user.account.create',
  'user.account.edit',
  'user.account.disable',
  'user.role.view',
  'user.role.manage',
  // Catalog & Inventory
  'catalog.product.view',
  'catalog.product.manage',
  'catalog.unit.manage',
  'catalog.brand.manage',
  'catalog.category.manage',
  'inventory.stock.view',
  'inventory.cost.view',
  'inventory.adjustment.create',
  // Parties
  'party.customer.view',
  'party.customer.manage',
  'party.supplier.view',
  'party.supplier.manage',
  'party.vendor.view',
  'party.vendor.manage',
  // Cash, Bank & Finance
  'cash.account.view',
  'cash.daily.view',
  'cash.session.start',
  'cash.session.close',
  'bank.account.view',
  'money.account.manage',
  'money.movement.create',
  // Sales, Purchases & Expenses
  'sale.invoice.view',
  'sale.invoice.create',
  'sale.payment.record',
  'sale.return.create',
  'purchase.bill.view',
  'purchase.bill.create',
  'purchase.payment.record',
  'purchase.return.create',
  'expense.record.view',
  'expense.record.create',
  // Recovery
  'recovery.view',
  'recovery.restore',
  'recovery.purge',
  // Accounting Periods & Backups (MOD-022)
  'periods.view',
  'periods.close',
  'periods.reopen',
  'backup.view',
  'backup.manage',
  // Offline Device Auth & Sync (MOD-020)
  'offline.device.view',
  'offline.device.manage',
  'offline.sync.push',
  'offline.conflict.resolve',
] as const;

export type PermissionCode = (typeof ALL_PERMISSIONS)[number];

export const DEFAULT_OWNER_PERMISSIONS: readonly PermissionCode[] = ALL_PERMISSIONS;

export interface SystemRoleDefinition {
  readonly code: 'owner' | 'manager' | 'cashier' | 'storekeeper' | 'accountant' | 'viewer';
  readonly name: string;
  readonly permissions: readonly PermissionCode[];
}

export const SYSTEM_ROLES: readonly SystemRoleDefinition[] = [
  {
    code: 'owner',
    name: 'Owner',
    permissions: DEFAULT_OWNER_PERMISSIONS,
  },
  {
    code: 'manager',
    name: 'Manager',
    permissions: ALL_PERMISSIONS.filter(
      (p) =>
        p !== 'recovery.purge' &&
        p !== 'user.role.manage' &&
        p !== 'periods.reopen' &&
        p !== 'backup.manage' &&
        p !== 'offline.device.manage',
    ),
  },
  {
    code: 'cashier',
    name: 'Cashier',
    permissions: [
      'catalog.product.view',
      'inventory.stock.view',
      'party.customer.view',
      'cash.account.view',
      'cash.daily.view',
      'cash.session.start',
      'cash.session.close',
      'bank.account.view',
      'sale.invoice.view',
      'sale.invoice.create',
      'sale.payment.record',
      'sale.return.create',
      'offline.device.view',
      'offline.sync.push',
    ],
  },
  {
    code: 'storekeeper',
    name: 'Storekeeper',
    permissions: [
      'catalog.product.view',
      'catalog.product.manage',
      'catalog.unit.manage',
      'catalog.brand.manage',
      'catalog.category.manage',
      'inventory.stock.view',
      'inventory.cost.view',
      'inventory.adjustment.create',
      'party.supplier.view',
      'purchase.bill.view',
      'purchase.bill.create',
      'purchase.return.create',
    ],
  },
  {
    code: 'accountant',
    name: 'Accountant',
    permissions: [
      'settings.setting.view',
      'audit.event.view',
      'party.customer.view',
      'party.supplier.view',
      'party.vendor.view',
      'cash.account.view',
      'cash.daily.view',
      'bank.account.view',
      'money.account.manage',
      'money.movement.create',
      'sale.invoice.view',
      'sale.payment.record',
      'purchase.bill.view',
      'purchase.payment.record',
      'expense.record.view',
      'expense.record.create',
      'periods.view',
      'periods.close',
    ],
  },
  {
    code: 'viewer',
    name: 'Viewer',
    permissions: [
      'settings.setting.view',
      'catalog.product.view',
      'inventory.stock.view',
      'party.customer.view',
      'party.supplier.view',
      'cash.account.view',
      'cash.daily.view',
      'bank.account.view',
      'sale.invoice.view',
      'purchase.bill.view',
      'expense.record.view',
    ],
  },
];

export interface DefaultGlAccount {
  readonly code: string;
  readonly name: string;
  readonly kind: 'ASSET' | 'LIABILITY' | 'EQUITY' | 'REVENUE' | 'EXPENSE';
  readonly normalSide: 'DEBIT' | 'CREDIT';
}

export const DEFAULT_GL_ACCOUNTS: readonly DefaultGlAccount[] = [
  { code: 'CASH:MAIN', name: 'Main Cash Drawer', kind: 'ASSET', normalSide: 'DEBIT' },
  { code: 'AR', name: 'Accounts Receivable (Customers)', kind: 'ASSET', normalSide: 'DEBIT' },
  { code: 'INVENTORY', name: 'Merchandise Inventory', kind: 'ASSET', normalSide: 'DEBIT' },
  { code: 'SUPPLIER_ADVANCE', name: 'Supplier Advances', kind: 'ASSET', normalSide: 'DEBIT' },
  { code: 'VENDOR_ADVANCE', name: 'Vendor Advances', kind: 'ASSET', normalSide: 'DEBIT' },
  { code: 'BORROWER_LOAN_RECEIVABLE', name: 'Borrower Loan Receivable', kind: 'ASSET', normalSide: 'DEBIT' },
  { code: 'AP', name: 'Accounts Payable (Suppliers)', kind: 'LIABILITY', normalSide: 'CREDIT' },
  { code: 'CUSTOMER_ADVANCE', name: 'Customer Deposits & Advances', kind: 'LIABILITY', normalSide: 'CREDIT' },
  { code: 'VENDOR_PAYABLE', name: 'Consignment Vendor Payable', kind: 'LIABILITY', normalSide: 'CREDIT' },
  { code: 'LENDER_LOAN_PAYABLE', name: 'Lender Loan Payable', kind: 'LIABILITY', normalSide: 'CREDIT' },
  { code: 'EXPENSE_PAYABLE', name: 'Unpaid Expense Payable', kind: 'LIABILITY', normalSide: 'CREDIT' },
  { code: 'OPENING_EQUITY', name: 'Opening Balance Equity', kind: 'EQUITY', normalSide: 'CREDIT' },
  { code: 'OWNER_CAPITAL', name: 'Owner Capital', kind: 'EQUITY', normalSide: 'CREDIT' },
  { code: 'OWNER_DRAWINGS', name: 'Owner Drawings', kind: 'EQUITY', normalSide: 'DEBIT' },
  { code: 'SALES_REVENUE', name: 'Sales Revenue', kind: 'REVENUE', normalSide: 'CREDIT' },
  { code: 'SALES_DISCOUNT', name: 'Sales Discounts & Allowances', kind: 'REVENUE', normalSide: 'DEBIT' },
  { code: 'SALES_RETURNS', name: 'Sales Returns & Allowances', kind: 'REVENUE', normalSide: 'DEBIT' },
  { code: 'ROUNDING_DIFF', name: 'Invoice Rounding Difference', kind: 'REVENUE', normalSide: 'CREDIT' },
  { code: 'COGS', name: 'Cost of Goods Sold', kind: 'EXPENSE', normalSide: 'DEBIT' },
  { code: 'INVENTORY_ADJUSTMENT', name: 'Inventory Adjustment Gain/Loss', kind: 'EXPENSE', normalSide: 'DEBIT' },
  { code: 'CASH_OVER_SHORT', name: 'Cash Over & Short', kind: 'EXPENSE', normalSide: 'DEBIT' },
  { code: 'EXPENSE:GENERAL', name: 'General Operating Expense', kind: 'EXPENSE', normalSide: 'DEBIT' },
  { code: 'WARRANTY_EXPENSE', name: 'Warranty Replacement & Service Expense', kind: 'EXPENSE', normalSide: 'DEBIT' },
];
