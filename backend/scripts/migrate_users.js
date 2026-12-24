const { migrateUsers, getStorageMode } = require('../services/sheetsService');

async function main() {
  const target = getStorageMode().spreadsheetId;
  const apply = process.argv[2] === '--apply';
  if (apply && (!target || process.argv[3] !== target)) throw new Error('Specify the configured spreadsheet ID after --apply');
  const { accounts, pending } = await migrateUsers(apply);
  console.log({ target, accounts, changedCells: pending, mode: apply ? 'applied' : 'preview' });
  if (apply && (await migrateUsers(false)).pending) throw new Error('Review outstanding USERS changes');
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
