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
const streamStallMessages = [
  'Stream stall timeout (EOF/Idle)',
  'Possible stream stall',
  'Possible stall',
  'Stream stall',
  'Stream stall events',
  'No new output or step progress detected for over 90s; may be long thinking or an upstream stream drop. Powertools never auto-cancels native requests; stop and retry manually if needed.',
  'Upstream stream connection dropped or hit the 10m idle timeout'
];
const streamStallTranslations = {
  fr: [
    'Expiration du flux (EOF/Idle)',
    'Interruption possible du flux',
    'Blocage possible',
    'Flux interrompu',
    'Interruptions de flux',
    'Aucune nouvelle sortie ni etape detectee depuis plus de 90 s ; reflexion longue ou coupure du flux amont. Powertools n interrompt jamais les requetes natives ; arretez et reessayez manuellement si besoin.',
    'La connexion de flux amont a ete coupee ou a atteint le delai d inactivite de 10 min'
  ],
  ja: [
    'ストリーム中断タイムアウト (EOF/Idle)',
    'ストリーム中断の可能性',
    '中断の可能性',
    'ストリーム中断',
    'ストリーム中断回数',
    '90 秒以上新しい出力やステップの進行が検出されていません。長い思考中または上流ストリーム切断の可能性があります。Powertools はネイティブ処理を自動中断しないため、必要に応じて手動で停止して再試行してください。',
    '上流ストリーム接続が予期せず切断されたか、10 分のアイドルタイムアウトに達しました'
  ],
  ko: [
    '스트림 중단 시간 초과 (EOF/Idle)',
    '스트림 중단 의심',
    '중단 의심',
    '스트림 중단',
    '스트림 중단 횟수',
    '90초 이상 새 출력이나 단계 진행이 감지되지 않았습니다. 긴 추론 중이거나 상위 스트림 끊김일 수 있습니다. Powertools는 네이티브 요청을 자동 취소하지 않으므로 필요 시 수동으로 중지 후 다시 시도하세요.',
    '상위 스트림 연결이 예기치 않게 끊겼거나 10분 유휴 시간 초과에 도달했습니다'
  ],
  de: [
    'Stream-Abbruch-Zeitueberschreitung (EOF/Idle)',
    'Moeglicher Stream-Abbruch',
    'Moeglicher Abbruch',
    'Stream-Abbruch',
    'Stream-Abbrueche',
    'Seit ueber 90 s keine neue Ausgabe oder Schrittfolge erkannt; moeglicherweise langes Denken oder ein abgebrochener Upstream-Stream. Powertools bricht native Anfragen nie automatisch ab; bei Bedarf manuell stoppen und erneut senden.',
    'Upstream-Stream-Verbindung unterbrochen oder 10-Minuten-Leerlauflimit erreicht'
  ],
  es: [
    'Tiempo agotado por corte de flujo (EOF/Idle)',
    'Posible corte de flujo',
    'Posible corte',
    'Corte de flujo',
    'Cortes de flujo',
    'No se detecta nueva salida ni avance de pasos desde hace mas de 90 s; puede ser pensamiento largo o un corte del flujo superior. Powertools nunca cancela solicitudes nativas automaticamente; detenga y reintente manualmente si lo necesita.',
    'La conexion de flujo superior se corto inesperadamente o alcanzo el limite de inactividad de 10 min'
  ],
  ru: [
    'Таймаут обрыва потока (EOF/Idle)',
    'Возможный обрыв потока',
    'Возможный обрыв',
    'Обрыв потока',
    'Обрывы потока',
    'Более 90 с нет нового вывода или шагов; возможно долгое размышление или обрыв внешнего потока. Powertools никогда не отменяет нативные запросы автоматически; при необходимости остановите и повторите вручную.',
    'Внешнее потоковое соединение прервалось или достигло 10-минутного таймаута простоя'
  ],
  vi: [
    'Het thoi gian do dut luong (EOF/Idle)',
    'Nghi ngo dut luong im lang',
    'Nghi dut luong',
    'Dut luong',
    'So lan dut luong',
    'Hon 90 giay khong co dau ra hoac buoc moi; co the dang suy luan lau hoac dut luong proxy. Powertools khong tu dong huy yeu cau goc; hay dung va thu lai thu cong neu can.',
    'Ket noi luong nguon bi ngat dot ngot hoac cham gioi han cho 10 phut'
  ],
  'pt-BR': [
    'Tempo limite por queda de fluxo (EOF/Idle)',
    'Possivel queda de fluxo',
    'Possivel queda',
    'Queda de fluxo',
    'Quedas de fluxo',
    'Nenhuma nova saida ou etapa detectada ha mais de 90 s; pode ser raciocinio longo ou queda do fluxo. O Powertools nunca cancela requisicoes nativas automaticamente; pare e tente novamente manualmente se precisar.',
    'Conexao de fluxo interrompida inesperadamente ou atingiu o limite ocioso de 10 min'
  ],
  tr: [
    'Akis kesintisi zaman asimi (EOF/Idle)',
    'Olasi akis kesintisi',
    'Olasi kesinti',
    'Akis kesintisi',
    'Akis kesintileri',
    '90 saniyeden uzun suredir yeni cikti veya adim algilanmadi; uzun dusunme veya ust akis kopmasi olabilir. Powertools yerel istekleri asla otomatik iptal etmez; gerekirse elle durdurup yeniden deneyin.',
    'Ust akis baglantisi beklenmedik sekilde koptu veya 10 dakikalik bos kalma suresine ulasti'
  ],
  th: [
    'หมดเวลาเนื่องจากสตรีมขาดช่วง (EOF/Idle)',
    'อาจเกิดสตรีมค้างเงียบ',
    'อาจสตรีมค้าง',
    'สตรีมขาดช่วง',
    'จำนวนครั้งที่สตรีมขาดช่วง',
    'ไม่พบข้อความหรือขั้นตอนใหม่เกิน 90 วินาที อาจกำลังคิดนานหรือสตรีมต้นทางหลุด Powertools จะไม่ยกเลิกคำขอเดิมโดยอัตโนมัติ หากจำเป็นให้หยุดและลองใหม่ด้วยตนเอง',
    'การเชื่อมต่อสตรีมต้นทางหลุดกะทันหันหรือครบเวลาว่าง 10 นาที'
  ]
};
const webdavMessages = [
  'WebDAV Sync',
  'WebDAV Cloud Sync',
  'Enable WebDAV sync',
  'WebDAV server URL',
  'Username',
  'App password',
  'Remote directory',
  'Save & test',
  'Backup now',
  'Restore latest',
  'Remote backups',
  'Sync master password & E2EE',
  'Sync master password (optional)',
  'Enable master password',
  'Export standalone offline decryptor (.html)',
  'Export decryptor',
  'WebDAV request timed out, please retry'
];
const webdavTranslations = {
  fr: ['Sync WebDAV', 'Synchronisation WebDAV', 'Activer la sync WebDAV', 'URL du serveur WebDAV', 'Nom d utilisateur', 'Mot de passe d application', 'Dossier distant', 'Enregistrer et tester', 'Sauvegarder', 'Restaurer la derniere', 'Sauvegardes distantes', 'Mot de passe maitre et E2EE', 'Mot de passe maitre (optionnel)', 'Activer le mot de passe maitre', 'Exporter le dechiffreur hors ligne (.html)', 'Exporter le dechiffreur', 'Delai de requete WebDAV depasse, veuillez reessayer'],
  ja: ['WebDAV 同期', 'WebDAV クラウド同期', 'WebDAV 同期を有効にする', 'WebDAV サーバー URL', 'ユーザー名', 'アプリパスワード', 'リモートディレクトリ', '保存してテスト', '今すぐバックアップ', '最新を復元', 'リモートバックアップ一覧', '同期マスターパスワードと E2EE', '同期マスターパスワード（任意）', 'マスターパスワードを有効化', 'オフライン復号ツールを書き出し (.html)', '復号ツールを書き出し', 'WebDAV リクエストがタイムアウトしました。再試行してください'],
  ko: ['WebDAV 동기화', 'WebDAV 클라우드 동기화', 'WebDAV 동기화 사용', 'WebDAV 서버 URL', '사용자 이름', '앱 비밀번호', '원격 디렉터리', '저장 및 테스트', '지금 백업', '최신 백업 복원', '원격 백업 목록', '동기화 마스터 비밀번호 및 E2EE', '동기화 마스터 비밀번호 (선택)', '마스터 비밀번호 설정', '오프라인 복호화 도구 내보내기 (.html)', '복호화 도구 내보내기', 'WebDAV 요청 시간이 초과되었습니다. 다시 시도하세요'],
  de: ['WebDAV-Sync', 'WebDAV-Cloud-Sync', 'WebDAV-Sync aktivieren', 'WebDAV-Server-URL', 'Benutzername', 'App-Passwort', 'Remote-Ordner', 'Speichern & testen', 'Jetzt sichern', 'Neueste wiederherstellen', 'Remote-Backups', 'Sync-Masterpasswort & E2EE', 'Sync-Masterpasswort (optional)', 'Masterpasswort aktivieren', 'Offline-Entschluesseler exportieren (.html)', 'Entschluesseler exportieren', 'WebDAV-Anfrage abgelaufen, bitte erneut versuchen'],
  es: ['Sync WebDAV', 'Sincronizacion WebDAV', 'Activar sync WebDAV', 'URL del servidor WebDAV', 'Usuario', 'Contrasena de aplicacion', 'Directorio remoto', 'Guardar y probar', 'Respaldar ahora', 'Restaurar ultima', 'Copias remotas', 'Contrasena maestra y E2EE', 'Contrasena maestra (opcional)', 'Activar contrasena maestra', 'Exportar descifrador sin conexion (.html)', 'Exportar descifrador', 'La solicitud WebDAV agoto el tiempo de espera, reintenta'],
  ru: ['WebDAV синхр.', 'Облачная синхронизация WebDAV', 'Включить синхронизацию WebDAV', 'URL сервера WebDAV', 'Имя пользователя', 'Пароль приложения', 'Удаленная папка', 'Сохранить и проверить', 'Создать копию', 'Восстановить последнюю', 'Удаленные копии', 'Мастер-пароль и E2EE', 'Мастер-пароль синхронизации (необяз.)', 'Включить мастер-пароль', 'Экспорт офлайн-дешифратора (.html)', 'Экспорт дешифратора', 'Превышено время ожидания запроса WebDAV, повторите попытку'],
  vi: ['Dong bo WebDAV', 'Dong bo dam may WebDAV', 'Bat dong bo WebDAV', 'Dia chi may chu WebDAV', 'Ten dang nhap', 'Mat khau ung dung', 'Thu muc tu xa', 'Luu va kiem tra', 'Sao luu ngay', 'Khoi phuc ban moi nhat', 'Danh sach ban sao luu tu xa', 'Mat khau chinh va E2EE', 'Mat khau chinh (tuy chon)', 'Bat mat khau chinh', 'Xuat cong cu giai ma ngoai tuyen (.html)', 'Xuat trinh giai ma', 'Yeu cau WebDAV het thoi gian cho, vui long thu lai'],
  'pt-BR': ['Sync WebDAV', 'Sincronizacao WebDAV', 'Ativar sincronizacao WebDAV', 'URL do servidor WebDAV', 'Usuario', 'Senha de aplicativo', 'Diretorio remoto', 'Salvar e testar', 'Fazer backup agora', 'Restaurar mais recente', 'Backups remotos', 'Senha mestra e E2EE', 'Senha mestra (opcional)', 'Ativar senha mestra', 'Exportar descriptografador offline (.html)', 'Exportar descriptografador', 'Tempo limite da solicitacao WebDAV excedido, tente novamente'],
  tr: ['WebDAV Esitleme', 'WebDAV Bulut Esitleme', 'WebDAV esitlemeyi etkinlestir', 'WebDAV sunucu URL', 'Kullanici adi', 'Uygulama parolasi', 'Uzak dizin', 'Kaydet ve test et', 'Simdi yedekle', 'En son yedegi geri yukle', 'Uzak yedekler', 'Ana parola ve E2EE', 'Esitleme ana parolasi (istege bagli)', 'Ana parolayi etkinlestir', 'Cevrimdisi sifre cozucu disa aktar (.html)', 'Sifre cozucuyu disa aktar', 'WebDAV istegi zaman asimina ugradi, lutfen tekrar deneyin'],
  th: ['ซิงค์ WebDAV', 'ซิงค์คลาวด์ WebDAV', 'เปิดใช้งานการซิงค์ WebDAV', 'URL เซิร์ฟเวอร์ WebDAV', 'ชื่อผู้ใช้', 'รหัสผ่านแอป', 'โฟลเดอร์ปลายทาง', 'บันทึกและทดสอบ', 'สำรองข้อมูลทันที', 'กู้คืนข้อมูลล่าสุด', 'รายการสำรองบนคลาวด์', 'รหัสผ่านหลักและการเข้ารหัส E2EE', 'รหัสผ่านหลักสำหรับการซิงค์ (ไม่บังคับ)', 'เปิดใช้รหัสผ่านหลัก', 'ส่งออกตัวถอดรหัสออฟไลน์ (.html)', 'ส่งออกตัวถอดรหัส', 'คำขอ WebDAV หมดเวลา โปรดลองอีกครั้ง']
};
const packs = Object.fromEntries(Object.entries({ fr, ja, ko, de, es, ru, vi, 'pt-BR': ptBR, tr, th }).map(([language, pack]) => [language, {
  ...pack,
  uiEntries: {
    ...pack.uiEntries,
    ...Object.fromEntries(accountSwitchMessages.map((key, index) => [key, accountSwitchTranslations[language][index]])),
    ...Object.fromEntries(streamStallMessages.map((key, index) => [key, streamStallTranslations[language][index]])),
    ...Object.fromEntries(webdavMessages.map((key, index) => [key, webdavTranslations[language][index]]))
  }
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
