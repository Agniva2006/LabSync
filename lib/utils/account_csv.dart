List<Map<String, dynamic>> parseAccountCsv(List<List<dynamic>> rows) {
  if (rows.isEmpty) return [];
  final headers = rows.first.map((v) => v.toString().toLowerCase()
      .replaceAll(RegExp('[^a-z]'), '')).toList();
  return rows.skip(1).where((row) => row.any((v) => v.toString().trim().isNotEmpty)).map((row) {
    String field(String name) {
      final index = headers.indexOf(name);
      return index < 0 || index >= row.length ? '' : row[index].toString().trim();
    }
    return <String, dynamic>{
      'name': field('name').isEmpty ? field('username') : field('name'),
      'email': field('email'),
      'department': field('department'),
      'role': field('role').toLowerCase(),
      'authorized_rooms': field('authorizedrooms'),
    };
  }).toList();
}
