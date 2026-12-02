import fr from './fr.mjs';
import ja from './ja.mjs';
import ko from './ko.mjs';
import de from './de.mjs';
import es from './es.mjs';
import ru from './ru.mjs';
import vi from './vi.mjs';
import ptBR from './pt-BR.mjs';
import tr from './tr.mjs';
import th from './th.mjs';

export const LANGUAGE_LABELS = Object.freeze({
  "zh-CN": "简体中文",
  "zh-TW": "繁體中文",
  "en": "English",
  "fr": "Français",
  "ja": "日本語",
  "ko": "한국어",
  "de": "Deutsch",
  "es": "Español",
  "ru": "Русский",
  "vi": "Tiếng Việt",
  "pt-BR": "Português (Brasil)",
  "tr": "Türkçe",
  "th": "ไทย"
});
export const SUPPORTED_LANGUAGES = Object.freeze(Object.keys(LANGUAGE_LABELS));
const accountSwitchMessages = [
  'Account switch failed',
  'An account switch is in progress',
  'The desktop did not confirm the target account after restart. Saved credentials were kept. Check the current login and retry.',
  'The target account could not be confirmed in time. Check the current login and retry.',
  'The restart did not complete the account switch. Check the current login and retry.',
  'The target account will be checked after startup',
  'Account switch confirmed',
  'Last account switch did not take effect; current login does not match the target account',
  'System credential does not match active UI account; auto sync paused to protect local credentials',
  'Missing or mismatched system credential detected; auto sync paused to protect local credentials'
];
const accountSwitchTranslations = {
  fr: [
    'Échec du changement de compte', 'Changement de compte en cours',
    'Le compte cible n’a pas été confirmé après le redémarrage. Les identifiants ont été conservés. Vérifiez la session et réessayez.',
    'Le compte cible n’a pas été confirmé à temps. Vérifiez la session et réessayez.',
    'Le redémarrage n’a pas terminé le changement de compte. Vérifiez la session et réessayez.',
    'Le compte cible sera vérifié après le démarrage', 'Changement de compte confirmé',
    'Le dernier changement de compte n’a pas pris effet ; la session actuelle ne correspond pas au compte cible',
    'Les identifiants système ne correspondent pas au compte actif dans l’interface ; synchronisation automatique suspendue pour protéger les identifiants locaux',
    'Identifiants système manquants ou incohérents ; synchronisation automatique suspendue pour protéger les identifiants locaux'
  ],
  ja: [
    'アカウントを切り替えられませんでした', 'アカウントを切り替えています',
    '再起動後に切り替え先のアカウントを確認できませんでした。保存済みの認証情報は保持されています。現在のログインを確認して再試行してください。',
    '制限時間内に切り替え先のアカウントを確認できませんでした。現在のログインを確認して再試行してください。',
    '再起動でアカウントの切り替えが完了しませんでした。現在のログインを確認して再試行してください。',
    '起動後に切り替え先のアカウントを確認します', 'アカウントの切り替えを確認しました',
    '前回のアカウント切り替えが反映されませんでした。現在のログインと切り替え先が一致しません',
    'システムの認証情報が現在のUI上のアカウントと一致しないため、ローカル認証情報を保護するため自動同期を一時停止しました',
    'システムの認証情報が見つからないか現在のUIアカウントと一致しないため、ローカル認証情報を保護するため自動同期を一時停止しました'
  ],
  ko: [
    '계정 전환 실패', '계정 전환 진행 중',
    '다시 시작한 후 대상 계정을 확인하지 못했습니다. 저장된 자격 증명은 유지됩니다. 현재 로그인을 확인하고 다시 시도하세요.',
    '제한 시간 내에 대상 계정을 확인하지 못했습니다. 현재 로그인을 확인하고 다시 시도하세요.',
    '다시 시작했지만 계정 전환을 완료하지 못했습니다. 현재 로그인을 확인하고 다시 시도하세요.',
    '시작한 후 대상 계정을 확인합니다', '계정 전환 확인 완료',
    '마지막 계정 전환이 적용되지 않았습니다. 현재 로그인이 대상 계정과 일치하지 않습니다',
    '시스템 자격 증명이 현재 UI 계정과 일치하지 않아 로컬 자격 증명을 보호하기 위해 자동 동기화를 일시 중지했습니다',
    '시스템 자격 증명이 없거나 현재 UI 계정과 일치하지 않아 로컬 자격 증명을 보호하기 위해 자동 동기화를 일시 중지했습니다'
  ],
  de: [
    'Kontowechsel fehlgeschlagen', 'Kontowechsel läuft',
    'Das Zielkonto wurde nach dem Neustart nicht bestätigt. Gespeicherte Anmeldedaten blieben erhalten. Prüfe die aktuelle Anmeldung und versuche es erneut.',
    'Das Zielkonto wurde nicht rechtzeitig bestätigt. Prüfe die aktuelle Anmeldung und versuche es erneut.',
    'Der Neustart hat den Kontowechsel nicht abgeschlossen. Prüfe die aktuelle Anmeldung und versuche es erneut.',
    'Das Zielkonto wird nach dem Start geprüft', 'Kontowechsel bestätigt',
    'Der letzte Kontowechsel ist nicht wirksam geworden; die aktuelle Anmeldung stimmt nicht mit dem Zielkonto überein',
    'Die Systemanmeldedaten stimmen nicht mit dem aktiven UI-Konto überein; automatische Synchronisierung zum Schutz lokaler Anmeldedaten pausiert',
    'Fehlende oder abweichende Systemanmeldedaten erkannt; automatische Synchronisierung zum Schutz lokaler Anmeldedaten pausiert'
  ],
  es: [
    'No se pudo cambiar de cuenta', 'Cambio de cuenta en curso',
    'No se confirmó la cuenta de destino tras reiniciar. Se conservaron las credenciales guardadas. Comprueba la sesión actual e inténtalo de nuevo.',
    'No se confirmó la cuenta de destino a tiempo. Comprueba la sesión actual e inténtalo de nuevo.',
    'El reinicio no completó el cambio de cuenta. Comprueba la sesión actual e inténtalo de nuevo.',
    'La cuenta de destino se comprobará después del inicio', 'Cambio de cuenta confirmado',
    'El último cambio de cuenta no surtió efecto; la sesión actual no coincide con la cuenta de destino',
    'La credencial del sistema no coincide con la cuenta activa de la interfaz; se pausó la sincronización automática para proteger las credenciales locales',
    'Se detectó una credencial del sistema ausente o distinta a la cuenta de la interfaz; se pausó la sincronización automática para proteger las credenciales locales'
  ],
  ru: [
    'Не удалось сменить аккаунт', 'Выполняется смена аккаунта',
    'После перезапуска целевой аккаунт не подтверждён. Сохранённые данные для входа не удалены. Проверьте текущий аккаунт и повторите попытку.',
    'Не удалось вовремя подтвердить целевой аккаунт. Проверьте текущий аккаунт и повторите попытку.',
    'Смена аккаунта после перезапуска не завершилась. Проверьте текущий аккаунт и повторите попытку.',
    'Целевой аккаунт будет проверен после запуска', 'Смена аккаунта подтверждена',
    'Предыдущая смена аккаунта не сработала; текущий вход не совпадает с целевым аккаунтом',
    'Системные учётные данные не совпадают с активным аккаунтом в интерфейсе; автосинхронизация приостановлена для защиты локальных данных',
    'Системные учётные данные отсутствуют или не совпадают с аккаунтом в интерфейсе; автосинхронизация приостановлена для защиты локальных данных'
  ],
  vi: [
    'Không thể chuyển tài khoản', 'Đang chuyển tài khoản',
    'Không xác nhận được tài khoản đích sau khi khởi động lại. Thông tin đăng nhập đã lưu vẫn được giữ. Hãy kiểm tra phiên đăng nhập rồi thử lại.',
    'Không xác nhận được tài khoản đích trong thời hạn. Hãy kiểm tra phiên đăng nhập rồi thử lại.',
    'Khởi động lại chưa hoàn tất việc chuyển tài khoản. Hãy kiểm tra phiên đăng nhập rồi thử lại.',
    'Tài khoản đích sẽ được kiểm tra sau khi khởi động', 'Đã xác nhận chuyển tài khoản',
    'Lần chuyển tài khoản trước chưa có hiệu lực; phiên đăng nhập hiện tại không khớp với tài khoản đích',
    'Thông tin xác thực hệ thống không khớp với tài khoản đang hiển thị trên giao diện; đã tạm dừng tự động đồng bộ để bảo vệ thông tin xác thực cục bộ',
    'Không tìm thấy thông tin xác thực hệ thống hoặc không khớp với tài khoản đang hiển thị; đã tạm dừng tự động đồng bộ để bảo vệ thông tin xác thực cục bộ'
  ],
  'pt-BR': [
    'Falha ao trocar de conta', 'Troca de conta em andamento',
    'A conta de destino não foi confirmada após reiniciar. As credenciais salvas foram mantidas. Confira a sessão atual e tente novamente.',
    'A conta de destino não foi confirmada a tempo. Confira a sessão atual e tente novamente.',
    'A reinicialização não concluiu a troca de conta. Confira a sessão atual e tente novamente.',
    'A conta de destino será verificada após a inicialização', 'Troca de conta confirmada',
    'A última troca de conta não entrou em vigor; o login atual não corresponde à conta de destino',
    'A credencial do sistema não corresponde à conta ativa na interface; sincronização automática pausada para proteger as credenciais locais',
    'Credencial do sistema ausente ou divergente detectada; sincronização automática pausada para proteger as credenciais locais'
  ],
  tr: [
    'Hesap değiştirilemedi', 'Hesap değiştiriliyor',
    'Yeniden başlatmadan sonra hedef hesap doğrulanamadı. Kayıtlı kimlik bilgileri korundu. Mevcut oturumu kontrol edip tekrar deneyin.',
    'Hedef hesap zamanında doğrulanamadı. Mevcut oturumu kontrol edip tekrar deneyin.',
    'Yeniden başlatma hesap değişikliğini tamamlamadı. Mevcut oturumu kontrol edip tekrar deneyin.',
    'Hedef hesap başlangıçtan sonra kontrol edilecek', 'Hesap değişikliği doğrulandı',
    'Son hesap değişikliği uygulanmadı; mevcut oturum hedef hesapla eşleşmiyor',
    'Sistem kimlik bilgisi etkin arayüz hesabıyla eşleşmiyor; yerel kimlik bilgilerini korumak için otomatik eşitleme duraklatıldı',
    'Eksik veya uyuşmayan sistem kimlik bilgisi algılandı; yerel kimlik bilgilerini korumak için otomatik eşitleme duraklatıldı'
  ],
  th: [
    'สลับบัญชีไม่สำเร็จ', 'กำลังสลับบัญชี',
    'ไม่สามารถยืนยันบัญชีปลายทางหลังรีสตาร์ท ข้อมูลรับรองที่บันทึกไว้ยังคงอยู่ กรุณาตรวจสอบการเข้าสู่ระบบปัจจุบันแล้วลองใหม่',
    'ไม่สามารถยืนยันบัญชีปลายทางได้ทันเวลา กรุณาตรวจสอบการเข้าสู่ระบบปัจจุบันแล้วลองใหม่',
    'การรีสตาร์ทไม่ได้ทำการสลับบัญชีให้เสร็จสมบูรณ์ กรุณาตรวจสอบการเข้าสู่ระบบปัจจุบันแล้วลองใหม่',
    'จะตรวจสอบบัญชีปลายทางหลังเปิดแอป', 'ยืนยันการสลับบัญชีแล้ว',
    'การสลับบัญชีครั้งล่าสุดยังไม่มีผล การเข้าสู่ระบบปัจจุบันไม่ตรงกับบัญชีปลายทาง',
    'ข้อมูลรับรองระบบไม่ตรงกับบัญชีที่แสดงบนหน้าจอ จึงหยุดการซิงค์อัตโนมัติชั่วคราวเพื่อปกป้องข้อมูลรับรองในเครื่อง',
    'ไม่พบข้อมูลรับรองระบบหรือไม่ตรงกับบัญชีที่แสดงบนหน้าจอ จึงหยุดการซิงค์อัตโนมัติชั่วคราวเพื่อปกป้องข้อมูลรับรองในเครื่อง'
  ]
};
const packs = Object.fromEntries(Object.entries({ fr, ja, ko, de, es, ru, vi, 'pt-BR': ptBR, tr, th }).map(([language, pack]) => [language, {
  ...pack,
  uiEntries: { ...pack.uiEntries, ...Object.fromEntries(accountSwitchMessages.map((key, index) => [key, accountSwitchTranslations[language][index]])) }
}]));

export function matchLocale(raw) {
  const tag = String(raw || '').split(/[.@]/)[0].trim().replaceAll('_', '-').toLowerCase();
  if (/^zh(?:-|$)/.test(tag)) return /^zh-(?:hant|tw|hk|mo)(?:-|$)/.test(tag) ? 'zh-TW' : 'zh-CN';
  const language = tag.split('-')[0];
  if (language === 'pt') return 'pt-BR';
  return SUPPORTED_LANGUAGES.includes(language) ? language : 'en';
}

export function getLocalePack(language) {
  return Object.hasOwn(packs, language) ? packs[language] : null;
}
