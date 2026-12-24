// In-memory Google Sheets adapter. No external access or live credentials.
const assert = require('node:assert/strict');
const { google } = require('googleapis');
const { columns } = require('../services/userSchema');
process.env.GOOGLE_CREDENTIALS = '{}';
process.env.SPREADSHEET_ID = 'offline';
const rows = [
  [...columns, 'Phone Number', 'Notes'],
  ['USR-001', 'Alex', 'user@gmail.com', 'old', 'admin', 'Science', 'ROOM-001', '42', '[template]', 'ENROLLED', '555', 'keep'],
  [], ['USR-002', 'Second', 'second@gmail.com', 'old', 'user'],
];
rows[0][3] = 'Password';
let batches = 0;
google.sheets = () => ({ spreadsheets: {
  get: async () => ({ data: { sheets: [{ properties: { title: 'USERS', sheetId: 0 } }] } }),
  values: {
    get: async () => ({ data: { values: structuredClone(rows) } }),
    append: async ({ resource }) => {
      rows.push(resource.values[0]);
      return { data: { updates: {} } };
    },
    update: async ({ range, resource }) => {
      const index = Number(range.split('!A')[1]) - 1;
      resource.values[0].forEach((value, i) => {
        if (value !== null) rows[index][i] = value;
      });
      return { data: { updatedCells: 1 } };
    },
  },
  batchUpdate: async ({ resource }) => {
    batches++;
    for (const { updateCells } of resource.requests) {
      const { sheetId, rowIndex, columnIndex } = updateCells.start;
      assert.equal(sheetId, 0);
      assert.ok([3, 10].includes(columnIndex));
      rows[rowIndex][columnIndex] = updateCells.rows[0].values[0].userEnteredValue?.stringValue || '';
    }
  },
} });

async function main() {
  const db = require('../services/sheetsService');
  const before = structuredClone(rows);
  const users = await db.getSheetData('USERS', { required: true });
  assert.equal(users[0].uin, '100000001');
  assert.equal(users[0].password, undefined);
  assert.equal(users[0]['Phone Number'], undefined);
  assert.equal(users[1]._rowNumber, 4);
  await db.migrateUsers(false);
  assert.deepEqual(rows, before);
  assert.equal(batches, 0);
  await db.appendRow('USERS', ['USR-003', 'New', 'new@gmail.com', '100000003', 'user']);
  assert.equal(rows[4][3], null);
  await db.migrateUsers(true);
  assert.equal(rows[0][3], 'UIN');
  assert.equal(rows[1][10], '');
  assert.equal(rows[1][11], 'keep');
  assert.equal(rows[4][3], '100000003');
  assert.equal(rows[1][8], '[template]');
  await db.migrateUsers(true);
  assert.equal(batches, 1);
  await db.updatePartialRow('USERS', 4, { role: 'admin' });
  assert.equal(rows[3][4], 'admin');
  assert.equal(rows[3][3], '100000002');
  assert.equal(rows[3][2], 'second@gmail.com');
  console.log('USERS migration checks passed');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
