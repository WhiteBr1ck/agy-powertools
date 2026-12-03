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
const convContextMenuMessages = [
  'Rename conversation',
  'Delete conversation',
  'Delete this conversation permanently? This action cannot be undone.',
  'Copy conversation name',
  'Copy conversation ID',
  'Failed to update unread status'
];
const convContextMenuTranslations = {
  fr: [
    'Renommer la conversation',
    'Supprimer la conversation',
    'Supprimer definitivement cette conversation ? Cette action est irreversible.',
    'Copier le nom de la conversation',
    'Copier l ID de la conversation',
    'Echec de la mise a jour du statut non lu'
  ],
  ja: [
    '会話の名前を変更',
    '会話を削除',
    'この会話を完全に削除しますか？この操作は取り消せません。',
    '会話名をコピー',
    '会話 ID をコピー',
    '未読状態の更新に失敗しました'
  ],
  ko: [
    '대화 이름 변경',
    '대화 삭제',
    '이 대화를 영구적으로 삭제하시겠습니까? 이 작업은 되돌릴 수 없습니다.',
    '대화 이름 복사',
    '대화 ID 복사',
    '읽지 않음 상태를 업데이트하지 못했습니다'
  ],
  de: [
    'Unterhaltung umbenennen',
    'Unterhaltung loeschen',
    'Diese Unterhaltung dauerhaft loeschen? Diese Aktion kann nicht rueckgaengig gemacht werden.',
    'Unterhaltungsnamen kopieren',
    'Unterhaltungs-ID kopieren',
    'Ungelesen-Status konnte nicht aktualisiert werden'
  ],
  es: [
    'Renombrar conversacion',
    'Eliminar conversacion',
    'Eliminar esta conversacion permanentemente? Esta accion no se puede deshacer.',
    'Copiar nombre de la conversacion',
    'Copiar ID de la conversacion',
    'No se pudo actualizar el estado de no leido'
  ],
  ru: [
    'Переименовать диалог',
    'Удалить диалог',
    'Удалить этот диалог навсегда? Это действие нельзя отменить.',
    'Копировать название диалога',
    'Копировать ID диалога',
    'Не удалось обновить статус непрочитанного'
  ],
  vi: [
    'Doi ten cuoc tro chuyen',
    'Xoa cuoc tro chuyen',
    'Xoa vinh vien cuoc tro chuyen nay? Hanh dong nay khong the hoan tac.',
    'Sao chep ten cuoc tro chuyen',
    'Sao chep ID cuoc tro chuyen',
    'Khong the cap nhat trang thai chua doc'
  ],
  'pt-BR': [
    'Renomear conversa',
    'Excluir conversa',
    'Excluir esta conversa permanentemente? Esta acao nao pode ser desfeita.',
    'Copiar nome da conversa',
    'Copiar ID da conversa',
    'Falha ao atualizar o status de nao lida'
  ],
  tr: [
    'Sohbeti yeniden adlandir',
    'Sohbeti sil',
    'Bu sohbet kalici olarak silinsin mi? Bu islem geri alinamaz.',
    'Sohbet adini kopyala',
    'Sohbet kimligini kopyala',
    'Okunmadi durumu guncellenemedi'
  ],
  th: [
    'เปลี่ยนชื่อการสนทนา',
    'ลบการสนทนา',
    'ลบการสนทนานี้อย่างถาวรหรือไม่ การดำเนินการนี้ไม่สามารถย้อนกลับได้',
    'คัดลอกชื่อการสนทนา',
    'คัดลอกรหัสการสนทนา',
    'อัปเดตสถานะยังไม่ได้อ่านไม่สำเร็จ'
  ]
};
const accountVerifyMessages = [
  'Window account',
  'Reapply',
  'Reapply saved credentials',
  'The window account could not be verified. Live quota is paused.'
];
const accountVerifyTranslations = {
  fr: [
    'Compte de cette fenêtre',
    'Réappliquer',
    'Réappliquer les identifiants enregistrés',
    'Le compte de cette fenêtre n’a pas pu être vérifié. Le suivi du quota en temps réel est suspendu.'
  ],
  ja: [
    'このウィンドウのアカウント',
    '再適用',
    '保存済みの認証情報を再適用',
    'このウィンドウのアカウントを確認できませんでした。リアルタイムの利用枠更新を一時停止しています。'
  ],
  ko: [
    '이 창의 계정',
    '다시 적용',
    '저장된 자격 증명 다시 적용',
    '이 창의 계정을 확인할 수 없습니다. 실시간 할당량 업데이트를 일시 중지했습니다.'
  ],
  de: [
    'Konto dieses Fensters',
    'Erneut anwenden',
    'Gespeicherte Anmeldedaten erneut anwenden',
    'Das Konto dieses Fensters konnte nicht bestätigt werden. Die Live-Aktualisierung des Kontingents ist pausiert.'
  ],
  es: [
    'Cuenta de esta ventana',
    'Volver a aplicar',
    'Volver a aplicar las credenciales guardadas',
    'No se pudo verificar la cuenta de esta ventana. Se ha pausado la actualización de la cuota en tiempo real.'
  ],
  ru: [
    'Аккаунт этого окна',
    'Применить снова',
    'Снова применить сохранённые учётные данные',
    'Не удалось подтвердить аккаунт этого окна. Обновление квоты в реальном времени приостановлено.'
  ],
  vi: [
    'Tài khoản của cửa sổ này',
    'Áp dụng lại',
    'Áp dụng lại thông tin đăng nhập đã lưu',
    'Không thể xác minh tài khoản của cửa sổ này. Đã tạm dừng cập nhật hạn mức theo thời gian thực.'
  ],
  'pt-BR': [
    'Conta desta janela',
    'Reaplicar',
    'Reaplicar as credenciais salvas',
    'Não foi possível verificar a conta desta janela. A atualização da cota em tempo real está pausada.'
  ],
  tr: [
    'Bu pencerenin hesabı',
    'Yeniden uygula',
    'Kayıtlı kimlik bilgilerini yeniden uygula',
    'Bu pencerenin hesabı doğrulanamadı. Gerçek zamanlı kota güncellemeleri duraklatıldı.'
  ],
  th: [
    'บัญชีของหน้าต่างนี้',
    'ใช้อีกครั้ง',
    'ใช้ข้อมูลรับรองที่บันทึกไว้อีกครั้ง',
    'ยืนยันบัญชีของหน้าต่างนี้ไม่ได้ จึงหยุดอัปเดตโควตาแบบเรียลไทม์ชั่วคราว'
  ]
};
const accountVerifyPatterns = {
  fr: [
    ['^System credentials belong to (.+)\\. The window account could not be verified\\. Live quota is paused\\.$', 'Les identifiants système appartiennent à $1. Le compte de cette fenêtre n’a pas pu être vérifié. Le suivi du quota en temps réel est suspendu.', ''],
    ['^Reapply the saved credentials for (.+)\\.$', 'Réappliquer les identifiants enregistrés pour $1.', '']
  ],
  ja: [
    ['^System credentials belong to (.+)\\. The window account could not be verified\\. Live quota is paused\\.$', 'システムの認証情報は $1 のものです。このウィンドウのアカウントを確認できませんでした。リアルタイムの利用枠更新を一時停止しています。', ''],
    ['^Reapply the saved credentials for (.+)\\.$', '$1 の保存済みの認証情報を再適用します。', '']
  ],
  ko: [
    ['^System credentials belong to (.+)\\. The window account could not be verified\\. Live quota is paused\\.$', '시스템 자격 증명은 $1 계정의 것입니다. 이 창의 계정을 확인할 수 없습니다. 실시간 할당량 업데이트를 일시 중지했습니다.', ''],
    ['^Reapply the saved credentials for (.+)\\.$', '$1 계정에 저장된 자격 증명을 다시 적용합니다.', '']
  ],
  de: [
    ['^System credentials belong to (.+)\\. The window account could not be verified\\. Live quota is paused\\.$', 'Die Systemanmeldedaten gehören zu $1. Das Konto dieses Fensters konnte nicht bestätigt werden. Die Live-Aktualisierung des Kontingents ist pausiert.', ''],
    ['^Reapply the saved credentials for (.+)\\.$', 'Gespeicherte Anmeldedaten für $1 erneut anwenden.', '']
  ],
  es: [
    ['^System credentials belong to (.+)\\. The window account could not be verified\\. Live quota is paused\\.$', 'Las credenciales del sistema pertenecen a $1. No se pudo verificar la cuenta de esta ventana. Se ha pausado la actualización de la cuota en tiempo real.', ''],
    ['^Reapply the saved credentials for (.+)\\.$', 'Volver a aplicar las credenciales guardadas de $1.', '']
  ],
  ru: [
    ['^System credentials belong to (.+)\\. The window account could not be verified\\. Live quota is paused\\.$', 'Системные учётные данные принадлежат аккаунту $1. Не удалось подтвердить аккаунт этого окна. Обновление квоты в реальном времени приостановлено.', ''],
    ['^Reapply the saved credentials for (.+)\\.$', 'Снова применить сохранённые учётные данные аккаунта $1.', '']
  ],
  vi: [
    ['^System credentials belong to (.+)\\. The window account could not be verified\\. Live quota is paused\\.$', 'Thông tin đăng nhập của hệ thống thuộc về $1. Không thể xác minh tài khoản của cửa sổ này. Đã tạm dừng cập nhật hạn mức theo thời gian thực.', ''],
    ['^Reapply the saved credentials for (.+)\\.$', 'Áp dụng lại thông tin đăng nhập đã lưu cho $1.', '']
  ],
  'pt-BR': [
    ['^System credentials belong to (.+)\\. The window account could not be verified\\. Live quota is paused\\.$', 'As credenciais do sistema pertencem a $1. Não foi possível verificar a conta desta janela. A atualização da cota em tempo real está pausada.', ''],
    ['^Reapply the saved credentials for (.+)\\.$', 'Reaplicar as credenciais salvas de $1.', '']
  ],
  tr: [
    ['^System credentials belong to (.+)\\. The window account could not be verified\\. Live quota is paused\\.$', 'Sistem kimlik bilgileri $1 hesabına ait. Bu pencerenin hesabı doğrulanamadı. Gerçek zamanlı kota güncellemeleri duraklatıldı.', ''],
    ['^Reapply the saved credentials for (.+)\\.$', '$1 hesabının kayıtlı kimlik bilgilerini yeniden uygula.', '']
  ],
  th: [
    ['^System credentials belong to (.+)\\. The window account could not be verified\\. Live quota is paused\\.$', 'ข้อมูลรับรองของระบบเป็นของ $1 ยืนยันบัญชีของหน้าต่างนี้ไม่ได้ จึงหยุดอัปเดตโควตาแบบเรียลไทม์ชั่วคราว', ''],
    ['^Reapply the saved credentials for (.+)\\.$', 'ใช้ข้อมูลรับรองที่บันทึกไว้ของ $1 อีกครั้ง', '']
  ]
};
const bundledRulesTranslations = {
  fr: ['Règles de conversation intégrées', 'Gérez les règles intégrées de Powertools. Redémarrez Antigravity et ouvrez une nouvelle conversation pour appliquer les modifications.'],
  ja: ['組み込みの会話ルール', 'Powertools の組み込みルールを切り替えます。変更を適用するには Antigravity を再起動し、新しい会話を開いてください。'],
  ko: ['기본 제공 대화 규칙', 'Powertools에서 기본 제공하는 규칙을 켜거나 끕니다. 변경 사항을 적용하려면 Antigravity를 다시 시작하고 새 대화를 여세요.'],
  de: ['Integrierte Gesprächsregeln', 'Steuere die integrierten Regeln von Powertools. Starte Antigravity neu und öffne ein neues Gespräch, um Änderungen anzuwenden.'],
  es: ['Reglas de conversación incluidas', 'Controla las reglas incluidas en Powertools. Reinicia Antigravity y abre una conversación nueva para aplicar los cambios.'],
  ru: ['Встроенные правила бесед', 'Управляйте встроенными правилами Powertools. Чтобы применить изменения, перезапустите Antigravity и откройте новую беседу.'],
  vi: ['Quy tắc hội thoại tích hợp', 'Bật hoặc tắt các quy tắc tích hợp của Powertools. Khởi động lại Antigravity và mở cuộc trò chuyện mới để áp dụng thay đổi.'],
  'pt-BR': ['Regras de conversa integradas', 'Ative ou desative as regras integradas do Powertools. Reinicie o Antigravity e abra uma nova conversa para aplicar as alterações.'],
  tr: ['Yerleşik sohbet kuralları', 'Powertools ile gelen kuralları açın veya kapatın. Değişiklikleri uygulamak için Antigravity’yi yeniden başlatın ve yeni bir sohbet açın.'],
  th: ['กฎการสนทนาในตัว', 'เปิดหรือปิดกฎในตัวของ Powertools เริ่ม Antigravity ใหม่และเปิดการสนทนาใหม่เพื่อใช้การเปลี่ยนแปลง']
};
const codebuddyExternalMessages = [
  'Local CodeBuddy',
  'CodeBuddy default',
  'Selected model is not in local configured CodeBuddy models; re-select or refresh catalog.',
  'Allow delegating local repository read/write, test, and review tasks to local Codex, CodeBuddy, or custom provider models via official MCP; disabled by default.'
];
const codebuddyExternalTranslations = {
  fr: [
    'CodeBuddy local',
    'CodeBuddy par défaut',
    'Le modèle sélectionné ne figure pas parmi les modèles CodeBuddy configurés localement ; sélectionnez un autre modèle ou actualisez le catalogue.',
    'Permet de déléguer la lecture, l’écriture, les tests et la revue du dépôt local à Codex, CodeBuddy ou aux modèles de fournisseurs personnalisés via MCP officiel ; désactivé par défaut.'
  ],
  ja: [
    'ローカル CodeBuddy',
    'CodeBuddy 既定',
    '選択中のモデルはローカルの CodeBuddy に設定されたモデル一覧にありません。選択し直すか、モデル一覧を更新してください。',
    '公式 MCP を通じてローカルリポジトリの読み書き、テスト、レビュー作業をローカル Codex、CodeBuddy、またはカスタムプロバイダーモデルに委任できます（デフォルト無効）。'
  ],
  ko: [
    '로컬 CodeBuddy',
    'CodeBuddy 기본값',
    '선택한 모델이 로컬 CodeBuddy에 구성된 모델 목록에 없습니다. 다시 선택하거나 목록을 새로고침하세요.',
    '공식 MCP를 통해 로컬 저장소 읽기/쓰기, 테스트 및 리뷰 작업을 로컬 Codex, CodeBuddy 또는 사용자 지정 공급자 모델에 위임할 수 있습니다(기본값: 꺼짐).'
  ],
  de: [
    'Lokales CodeBuddy',
    'CodeBuddy-Standard',
    'Das ausgewählte Modell ist nicht in den lokal konfigurierten CodeBuddy-Modellen enthalten; bitte neu auswählen oder den Katalog aktualisieren.',
    'Ermöglicht das Delegieren von Lese-, Schreib-, Test- und Review-Aufgaben im lokalen Repository an lokales Codex, CodeBuddy oder benutzerdefinierte Anbieter-Modelle über offizielles MCP; standardmäßig deaktiviert.'
  ],
  es: [
    'CodeBuddy local',
    'CodeBuddy predeterminado',
    'El modelo seleccionado no está en los modelos de CodeBuddy configurados localmente; vuelve a seleccionarlo o actualiza el catálogo.',
    'Permite delegar tareas de lectura, escritura, pruebas y revisión del repositorio local a Codex local, CodeBuddy o modelos de proveedores personalizados mediante MCP oficial; desactivado por defecto.'
  ],
  ru: [
    'Локальный CodeBuddy',
    'CodeBuddy по умолчанию',
    'Выбранная модель отсутствует среди локально настроенных моделей CodeBuddy; выберите другую модель или обновите каталог.',
    'Позволяет делегировать чтение, изменение, тестирование и проверку локального репозитория локальному Codex, CodeBuddy или моделям пользовательских провайдеров через официальный MCP; по умолчанию отключено.'
  ],
  vi: [
    'CodeBuddy cục bộ',
    'CodeBuddy mặc định',
    'Mô hình đã chọn không có trong danh sách mô hình CodeBuddy cấu hình cục bộ; hãy chọn lại hoặc làm mới danh mục.',
    'Cho phép ủy quyền đọc/ghi, kiểm thử và đánh giá kho lưu trữ cục bộ cho Codex cục bộ, CodeBuddy hoặc mô hình nhà cung cấp tùy chỉnh qua MCP chính thức; mặc định tắt.'
  ],
  'pt-BR': [
    'CodeBuddy local',
    'CodeBuddy padrão',
    'O modelo selecionado não está nos modelos do CodeBuddy configurados localmente; selecione novamente ou atualize o catálogo.',
    'Permite delegar leitura, edição, testes e revisão do repositório local para o Codex local, CodeBuddy ou modelos de provedores personalizados via MCP oficial; desativado por padrão.'
  ],
  tr: [
    'Yerel CodeBuddy',
    'CodeBuddy varsayılanı',
    'Seçilen model yerel olarak yapılandırılmış CodeBuddy modellerinde yok; yeniden seçin veya kataloğu yenileyin.',
    'Resmi MCP üzerinden yerel depo okuma/yazma, test ve inceleme görevlerini yerel Codex, CodeBuddy veya özel sağlayıcı modellerine devretmeye izin verir; varsayılan olarak kapalıdır.'
  ],
  th: [
    'CodeBuddy ในเครื่อง',
    'ค่าเริ่มต้น CodeBuddy',
    'โมเดลที่เลือกไม่อยู่ในรายการโมเดล CodeBuddy ที่ตั้งค่าไว้ในเครื่อง กรุณาเลือกใหม่หรือรีเฟรชรายการ',
    'อนุญาตให้มอบหมายงานอ่าน/เขียน ทดสอบ และตรวจสอบโค้ดในเครื่องไปยัง Codex ในเครื่อง, CodeBuddy หรือโมเดลผู้ให้บริการแบบกำหนดเองผ่าน MCP อย่างเป็นทางการ; ปิดไว้เป็นค่าเริ่มต้น'
  ]
};

const packs = Object.fromEntries(Object.entries({ fr, ja, ko, de, es, ru, vi, 'pt-BR': ptBR, tr, th }).map(([language, pack]) => [language, {
  ...pack,
  patterns: [
    ...accountVerifyPatterns[language],
    ...(Array.isArray(pack.patterns) ? pack.patterns : [])
  ],
  uiEntries: {
    ...pack.uiEntries,
    'Bundled conversation rules': bundledRulesTranslations[language][0],
    'Control the bundled Powertools rules. Restart Antigravity and open a new conversation to apply changes.': bundledRulesTranslations[language][1],
    ...Object.fromEntries(codebuddyExternalMessages.map((key, index) => [key, codebuddyExternalTranslations[language][index]])),
    ...Object.fromEntries(accountSwitchMessages.map((key, index) => [key, accountSwitchTranslations[language][index]])),
    ...Object.fromEntries(accountVerifyMessages.map((key, index) => [key, accountVerifyTranslations[language][index]])),
    ...Object.fromEntries(streamStallMessages.map((key, index) => [key, streamStallTranslations[language][index]])),
    ...Object.fromEntries(convContextMenuMessages.map((key, index) => [key, convContextMenuTranslations[language][index]]))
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
