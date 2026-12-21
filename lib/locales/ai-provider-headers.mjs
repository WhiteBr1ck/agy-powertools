const keys = [
  'Custom headers',
  'Invalid headers. Use Name: value, one per line.'
];

const translations = {
  fr: [
    'En-têtes personnalisés',
    'En-têtes invalides. Utilisez le format Name: value, un par ligne.'
  ],
  ja: [
    'カスタムヘッダー',
    'ヘッダーが無効です。Name: value の形式で 1 行に 1 つ入力してください。'
  ],
  ko: [
    '사용자 지정 헤더',
    '헤더가 올바르지 않습니다. Name: value 형식으로 한 줄에 하나씩 입력하세요.'
  ],
  de: [
    'Eigene Header',
    'Ungültige Header. Verwenden Sie pro Zeile das Format Name: value.'
  ],
  es: [
    'Encabezados personalizados',
    'Encabezados no válidos. Usa el formato Name: value, uno por línea.'
  ],
  ru: [
    'Пользовательские заголовки',
    'Недопустимые заголовки. Используйте формат Name: value, по одному на строку.'
  ],
  vi: [
    'Header tùy chỉnh',
    'Header không hợp lệ. Dùng định dạng Name: value, mỗi dòng một header.'
  ],
  'pt-BR': [
    'Cabeçalhos personalizados',
    'Cabeçalhos inválidos. Use o formato Name: value, um por linha.'
  ],
  tr: [
    'Özel HTTP başlıkları',
    'Geçersiz başlıklar. Her satıra bir tane olacak şekilde Name: value biçimini kullanın.'
  ],
  th: [
    'เฮดเดอร์แบบกำหนดเอง',
    'เฮดเดอร์ไม่ถูกต้อง ใช้รูปแบบ Name: value บรรทัดละหนึ่งรายการ'
  ]
};

export function customProviderHeadersUiEntries(language) {
  const values = translations[language];
  if (!Array.isArray(values)) return {};
  return Object.fromEntries(keys.map((key, index) => [key, values[index]]));
}
