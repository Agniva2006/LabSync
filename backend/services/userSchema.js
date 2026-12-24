// Row writers use this logical order. Map it to physical columns by header.
const columns = ['userId', 'username', 'email', 'UIN', 'role', 'department',
  'authorized_rooms', 'fingerprintId', 'faceDescriptor', 'faceStatus'];
function key(value) {
  const name = String(value || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  return name === 'name' ? 'username' : name;
}
const obsolete = /^(?:password|passwordhash|hashedpassword|passwd|(?:mobile|phone|contact)(?:no|number)?|mobilephone(?:number)?)$/;

function makeUin(id) {
  const value = String(id || '').trim();
  if (!value) throw new Error('Missing user ID');
  const sequence = /^USR-(\d+)$/.exec(value);
  // Distinct namespaces for allocated IDs and older custom account IDs.
  if (sequence) return '1' + sequence[1].padStart(8, '0');
  return '2' + BigInt('0x' + Buffer.from(value).toString('hex')).toString();
}

function planUsers(rows) {
  const headers = [...(rows[0] || [])];
  const indices = () => columns.map(c => headers.findIndex(h => key(h) === key(c)));
  const removed = [];
  headers.forEach((h, i) => { if (obsolete.test(key(h))) removed.push(i); });
  if (!headers.length) throw new Error('Missing USERS header');
  if (!headers.some(h => key(h) === 'uin')) {
    const free = Math.max(...rows.map(row => row.length));
    if (!removed.length && free >= 26) throw new Error('No free UIN column within A:Z');
    headers[removed[0] ?? free] = 'UIN';
  }
  const map = indices();
  if (map.some(i => i < 0) || columns.some(c => headers.filter(h => key(h) === key(c)).length !== 1)) {
    throw new Error('Unexpected USERS schema. Check column names before migrating.');
  }
  const target = map[3];
  const changes = [];
  const seen = new Set();
  const ids = new Set();
  const add = (row, column, value) => changes.push({ row, column, value });
  if (rows[0][target] !== 'UIN') add(0, target, 'UIN');
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    for (const j of removed) {
      if (j !== target && row[j] !== undefined && row[j] !== '') add(i, j, '');
    }
    if (!i) continue;
    const id = String(row[map[0]] || '').trim();
    if (!id) {
      if (row[map[2]]) throw new Error('Missing user ID at row ' + (i + 1));
      if (removed.includes(target) && row[target]) add(i, target, '');
      continue;
    }
    const existing = removed.includes(target) ? '' : String(row[target] || '').trim();
    const uin = existing || makeUin(id);
    if (!/^\d+$/.test(uin) || seen.has(uin) || ids.has(id.toLowerCase())) {
      throw new Error('Invalid or duplicate UIN/user ID at row ' + (i + 1));
    }
    ids.add(id.toLowerCase());
    seen.add(uin);
    if (!existing) add(i, target, uin);
  }
  return { map, changes, legacy: removed };
}

function userRow(values, map) {
  const result = Array(Math.max(...map) + 1).fill(null);
  values.forEach((value, i) => {
    if (i < map.length) result[map[i]] = value ?? null;
  });
  return result;
}

module.exports = { columns, makeUin, planUsers, userRow };
