// Product config: everything product-specific lives here, never in core/.
// VoltBook / HydraBook get their own file with the same shape.
export const PRODUCT = {
  productId: 'meblibook',
  name: 'MebliBook',
  schemaVersion: 1,
  baseCurrency: 'UAH',
  currencies: ['UAH', 'USD', 'EUR'],
  currencySigns: { UAH: '₴', USD: '$', EUR: '€' },
  theme: { brand: '#3a322a', accent: '#9a6b42', accent2: '#d0a173', bg: '#f2f1ee', card: '#ffffff', ink: '#1e1e1e' },
  statuses: ['Заявка', 'Замір', 'Прорахунок', 'Погоджено', 'Виробництво', 'Монтаж', 'Здано', 'Відмова'],
  // entities whose records are money: append-only ledger (void + correction_of)
  ledgerEntities: ['payments', 'expenses', 'payouts'],
  defaultWallets: [
    { id: 'wal_cash_uah', name: 'Готівка ₴', currency: 'UAH' },
    { id: 'wal_cash_usd', name: 'Готівка $', currency: 'USD' },
    { id: 'wal_cash_eur', name: 'Готівка €', currency: 'EUR' },
    { id: 'wal_card', name: 'Карта', currency: 'UAH' },
    { id: 'wal_supplier', name: 'Баланс у постачальника', currency: 'UAH' }
  ],
  drive: { folderName: 'MebliBook', compactAfterOps: 50 },
  mirror: { everyMs: 20 * 60 * 1000, readOnlyNote: 'Тільки для перегляду — редагуйте в MebliBook' },
  // filled when the Google Cloud project exists; empty = local-only mode
  googleClientId: '418905473238-5s7bvq594vdrbuchvss45s357m6g6gih.apps.googleusercontent.com'
};
