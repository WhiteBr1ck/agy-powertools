// The menu reuses the existing "All devices" and "This device" entries.
const translations = {
  fr: ['Sélecteur d’appareil dans la barre latérale', 'Filtrez les projets, les conversations, les favoris épinglés et les conversations en cours par appareil dans la barre latérale. Le choix est enregistré uniquement sur cet appareil.'],
  ja: ['サイドバーのデバイス切り替え', 'サイドバーのプロジェクト、会話、ピン留めした会話、実行中の会話をデバイス別に絞り込みます。選択はこのデバイスにのみ保存されます。'],
  ko: ['사이드바 기기 전환기', '사이드바의 프로젝트, 대화, 고정된 대화 및 진행 중인 대화를 기기별로 필터링합니다. 선택 사항은 이 기기에만 저장됩니다.'],
  de: ['Geräteauswahl in der Seitenleiste', 'Projekte, Unterhaltungen, angeheftete und laufende Chats in der Seitenleiste nach Gerät filtern. Die Auswahl wird nur auf diesem Gerät gespeichert.'],
  es: ['Selector de dispositivo en la barra lateral', 'Filtra por dispositivo los proyectos, las conversaciones y los chats fijados y en curso en la barra lateral. La selección solo se guarda en este dispositivo.'],
  ru: ['Переключатель устройств на боковой панели', 'Фильтруйте проекты, беседы, закреплённые и активные чаты на боковой панели по устройству. Выбор сохраняется только на этом устройстве.'],
  vi: ['Bộ chuyển thiết bị ở thanh bên', 'Lọc dự án, cuộc trò chuyện, cuộc trò chuyện đã ghim và đang chạy trên thanh bên theo thiết bị. Lựa chọn chỉ được lưu trên thiết bị này.'],
  'pt-BR': ['Seletor de dispositivos na barra lateral', 'Filtre projetos, conversas, chats fixados e em andamento na barra lateral por dispositivo. A seleção é salva apenas neste dispositivo.'],
  tr: ['Kenar çubuğunda cihaz seçici', 'Kenar çubuğundaki projeleri, sohbetleri, sabitlenmiş ve devam eden sohbetleri cihaza göre filtreleyin. Seçim yalnızca bu cihazda kaydedilir.'],
  th: ['ตัวสลับอุปกรณ์ในแถบด้านข้าง', 'กรองโปรเจกต์ การสนทนา แชทที่ปักหมุดและแชทที่กำลังทำงานในแถบด้านข้างตามอุปกรณ์ ระบบจะบันทึกการเลือกไว้บนอุปกรณ์นี้เท่านั้น']
};

export function sidebarMachineSwitcherUiEntries(language) {
  const values = translations[language];
  if (!values) return {};
  return {
    'Sidebar device switcher': values[0],
    'Filter sidebar projects, conversations, pinned and running chats by device. The selection is saved only on this device.': values[1]
  };
}
