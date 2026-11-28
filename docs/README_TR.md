<div align="center">
  <img src="../assets/logo.svg" width="72" height="72" alt="Agy Powertools Logo" />
  <h1>Agy Powertools</h1>
  <p><strong>Antigravity 2.0 için yerel geliştirme eklentisi</strong></p>
  <p>Çok dilli arayüz, bağlam ve kullanım istatistikleri, kompakt düzen, sohbet dallandırma ve düzenleme, çoklu hesap geçişi, TUN'suz proxy, SSH ve WSL2 desteği</p>
  <!-- plugin-badges:start -->
  <p>
    <a href="https://github.com/WhiteBr1ck/agy-powertools/releases"><img src="https://img.shields.io/github/v/release/WhiteBr1ck/agy-powertools?label=Release&color=2563eb" height="20" alt="Release" /></a>
    <a href="https://github.com/WhiteBr1ck/agy-powertools/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/WhiteBr1ck/agy-powertools/ci.yml?label=CI" height="20" alt="CI" /></a>
    <a href="../LICENSE"><img src="https://img.shields.io/github/license/WhiteBr1ck/agy-powertools?label=License&color=16a34a" height="20" alt="MIT License" /></a>
    <img src="https://img.shields.io/badge/Antigravity-2.35.0-0f172a" height="20" alt="Antigravity 2.35.0" />
    <img src="https://img.shields.io/badge/Node.js-%3E%3D22.13-339933" height="20" alt="Node.js >= 22.13" />
    <img src="https://img.shields.io/badge/Platform-Windows%20%7C%20macOS%20%7C%20Linux%20%7C%20WSL2-475569" height="20" alt="Platform" />
  </p>
  <!-- plugin-badges:end -->
  <p><a href="../README.md">简体中文</a> | <a href="README_ZH_TW.md">繁體中文</a> | <a href="../README_EN.md">English</a> | <a href="README_FR.md">Français</a> | <a href="README_JA.md">日本語</a> | <a href="README_KO.md">한국어</a> | <a href="README_DE.md">Deutsch</a> | <a href="README_ES.md">Español</a> | <a href="README_RU.md">Русский</a> | <a href="README_VI.md">Tiếng Việt</a> | <strong>Türkçe</strong></p>
  <p>
    <a href="#ekran-goruntuleri">Ekran Görüntüleri</a> |
    <a href="#ozellikler">Özellikler</a> |
    <a href="#kurulum">Kurulum</a> |
    <a href="#yapilandirma">Yapılandırma</a> |
    <a href="#surum-notlari">Sürüm Notları</a>
  </p>
</div>

<p align="center">
  <img src="./images/hero-workspace.png" alt="Agy Powertools çalışma alanı" width="100%" />
</p>

> Yerel hata ayıklama arayüzü üzerinden Antigravity 2.0'a bağlanır ve yerel SQLite ile JSONL oturum dosyalarını salt okunur biçimde okur. İstemci kurulum dosyalarını değiştirmez ve harici web sayfaları açmaz.

---

<a id="ekran-goruntuleri"></a>
## Ekran Görüntüleri

<table>
  <tr>
    <th width="50%">Bağlam Penceresi ve Hız İstatistikleri</th>
    <th width="50%">Genel Bakış Görev İlerlemesi ve Kota</th>
  </tr>
  <tr>
    <td>
      <img src="./images/card-composer.png" alt="Bağlam penceresi ve hız istatistikleri" width="100%" />
      <p>Model seçicinin yanında bağlam kullanımını, önbellek yeniden kullanımını ve üretim hızını görün; isteğe bağlı olarak yazım kutusu çevresinde kota halkasını etkinleştirin.</p>
    </td>
    <td>
      <img src="./images/card-overview-panel.png" alt="Genel Bakış görev ilerlemesi ve kota" width="100%" />
      <p>Sağdaki Genel Bakış panelinde canlı yürütme adımlarını, adım sürelerini ve kalan model kotalarını takip edin; daraltmak için bölüm başlıklarına tıklayın.</p>
    </td>
  </tr>
  <tr>
    <th>Kullanım Özeti (Açık Tema)</th>
    <th>Kullanım Özeti (Koyu Tema)</th>
  </tr>
  <tr>
    <td>
      <img src="./images/card-dashboard-light.png" alt="Açık temada kullanım özeti" width="100%" />
      <p>Varsayılan olarak mevcut haftalık kota döngüsünü baz alır; istek sayısını, tokenları, önbellek isabet oranını, tahmini maliyeti, 53 haftalık ısı haritasını ve model sağlığını gösterir.</p>
    </td>
    <td>
      <img src="./images/card-dashboard-dark.png" alt="Koyu temada kullanım özeti" width="100%" />
      <p>İstemcinin açık ve koyu temalarına uyum sağlar; modeller arasında token payını, maliyet payını, önbellek isabet oranını ve hızı karşılaştırır.</p>
    </td>
  </tr>
  <tr>
    <th>İstekler ve Önbellek Anomalileri</th>
    <th>Çoklu Hesap ve Kota Yöneticisi (Varsayılan kapalı)</th>
  </tr>
  <tr>
    <td>
      <img src="./images/card-requests.png" alt="İstek olayları ve önbellek anomalileri" width="100%" />
      <p>İstekleri hesaba, modele, sohbete ve duruma göre filtreleyin; soğuk başlangıçları ve sıkıştırmaları yok sayarak kısa aralıklı önbellek düşüşlerini işaretleyin.</p>
    </td>
    <td>
      <img src="./images/card-accounts.png" alt="Çoklu hesap geçişi ve kota yönetimi" width="100%" />
      <p>İşletim sistemi anahtarlıkları üzerinden birden fazla Google hesabını yerelde saklayıp değiştirin; 5 saatlik ve haftalık kotaları tek yerden izleyin.</p>
    </td>
  </tr>
  <tr>
    <th>Dil ve Görünüm Ayarları</th>
    <th>TUN'suz Proxy (Varsayılan kapalı)</th>
  </tr>
  <tr>
    <td>
      <img src="./images/card-settings.png" alt="Dil ve görünüm ayarları" width="100%" />
      <p>11 arayüz dili arasından seçim yapın; kompakt düzeni, kullanıcı balonu renklendirmesini, token birimini ve para birimini yönetin.</p>
    </td>
    <td>
      <img src="./images/card-proxy.png" alt="TUN'suz uygulama proxy ayarları" width="100%" />
      <p>Yalnızca Antigravity'yi yerleşik bağlantı testleri, HTTP/1.1 zorlama ve uygulama içi güncelleme doğrulamasıyla HTTP veya SOCKS5 üzerinden yönlendirin.</p>
    </td>
  </tr>
</table>

---

<a id="ozellikler"></a>
## Özellikler

- **Çok dilli arayüz (11 dil)**: Sohbet metinlerine ve kod bloklarına dokunmadan Powertools panellerini, yaygın Antigravity menülerini, izin pencerelerini, ayarları ve Swarm iframe'lerini yerelleştirir.
- **Bağlam ve hız telemetrisi**: Yazım kutusunun yanına alt ajan istatistikleri dahil bağlam kullanım halkası (önbellek yeniden kullanımı, sıkıştırma sayısı, Orchestrator planlayıcı/yürütücü çubukları) ve hız göstergesi (`tok/s`, TTFT, model/araç süresi ve tahmini oturum maliyeti) ekler.
- **Yerel kullanım ve istek panosu**: Masaüstü ve `agy` CLI kullanımını birleştiren `Powertools` kenar çubuğu sayfası ekler; 53 haftalık ısı haritası, token/maliyet grafikleri, istek günlüğü, önbellek anomalisi bayrakları, tek tıkla hata kopyalama, kota tahminleri ve resmi API fiyat yenileme sunar.
- **Kompakt düzen ve canlı aşama güncellemeleri**: İstemci yazı tipi boyutunu korurken satır yüksekliğini ve blok boşluklarını sıkılaştırır; çok adımlı araç çalışmalarında kısa ilerleme güncellemeleri gösterir ve tamamlandığında üst süre başlığında toplar.
- **Sohbet dallandırma ve yerinde düzenleme**: Herhangi bir yanıttan veya sohbet menüsünden tam geçmişi koruyarak yeni sohbet çatallayın (alt ajan çağıranlar dahil) ya da gönderilen mesajları Antigravity'nin yerel düzenleyicisiyle yerinde düzenleyin.
- **Çoklu hesap geçişi (varsayılan kapalı)**: Düz metin token saklamadan birden fazla Google hesabını izole tutmak için Windows Credential Manager, macOS Keychain veya Linux Secret Service kullanır; kenar çubuğundan 5 saatlik/haftalık kotaları görüntüleyip geçiş yapmanızı sağlar.
- **TUN'suz uygulama proxy'si (varsayılan kapalı)**: Yeniden başlatmada yalnızca Antigravity için proxy bayrakları ve ortam değişkenleri enjekte eder; HTTP CONNECT / SOCKS5 testi, soğuk başlangıç istemleri ve `EOF` kopmalarını azaltmak için isteğe bağlı `GODEBUG=http2client=0` desteği sunar.
- **SSH uzak ve WSL2 desteği**: Sunucuya hiçbir şey kurmadan yerel OpenSSH üzerinden masaüstü `SSH` pencerelerinde uzak oturum, alt ajan ve pano metriklerini okur; NAT ve Mirrored ağ kiplerinde yerleşik WSL2 arka uçlarını destekler.
- **Dosya sağ tık menüsü ve yardımcı araçlar**: Sohbete eklemek, yerel uygulamayla açmak (`#L:C` atlamalı), klasörde göstermek veya yolunu kopyalamak için dosya bağlantılarına ya da Dosyalar ağacına sağ tıklayın.

---

## Küçük Ama Havalı Özellikler

<p align="center">
  <img src="./images/card-border-beam.webp" alt="Çalışan yazım kutusu kenar ışını önizlemesi" width="100%" />
</p>

- **Çalışan yazım kutusu kenar ışını (varsayılan kapalı)**: [border-beam-ios](https://github.com/ismnoiet/border-beam-ios) esinlenmeli hafif yuvarlatılmış dikdörtgen SDF WebGL gölgelendiricisiyle ajan çalışırken yazım kutusu çevresinde akıcı bir ışık izi oluşturur; tur bittiğinde sıfır boşta CPU/GPU maliyetiyle söner. 6 renk paleti (`Gemini`, `Aurora`, `Colorful`, `Neon`, `Accent`, `Quota`) ve Ayarlar'da canlı **Önizlemeyi dene** düğmesi içerir.

---

<a id="kurulum"></a>
## Kurulum

> Gereksinimler: Antigravity kurulmuş ve en az bir kez çalıştırılmış olmalıdır. Yerel Node.js `>= 22.13` kullanır veya Antigravity ile gelen `agy-node` çalışma zamanına düşer. `npm install` veya yönetici yetkisi gerekmez.

### Seçenek 1: Bir Ajana Kurdurma (Önerilen)

Antigravity'ye veya yerel bir kodlama ajanına şu istemi gönderin:

> Please install Agy Powertools from https://github.com/WhiteBr1ck/agy-powertools . Read README_EN.md and docs/INSTALL_AGENT.md first, and run the unified installer provided by the project using local Node.js or Antigravity's bundled runtime. Keep all other plugins, account settings, and chat history intact, and do not force-close the running client. Verify the installed version afterward and remind me if a client restart is needed.

Ayrıntılar için [Ajan kurulum rehberi](INSTALL_AGENT.md) dosyasına bakın.

### Seçenek 2: Komut Satırı

[Releases](https://github.com/WhiteBr1ck/agy-powertools/releases) sayfasından en son ZIP paketini indirip çıkartın (veya bu repoyu klonlayın) ve çalıştırın:

```powershell
# Windows (PowerShell)
powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1
```

```sh
# macOS / Linux / WSL2
sh ./install.sh
```

Yeniden kurulum kayıtlı ayarlarınızı korur ve çalışan Antigravity penceresini zorla kapatmaz. Mevcut göreviniz bittiğinde Antigravity'yi yeniden başlatın; sol kenar çubuğunda **Powertools** görünecektir.

### Güncelleme ve Kaldırma

- **Uygulama içi güncelleme**: **Powertools -> Ayarlar -> Hakkında -> Güncellemeleri denetle** yolunu izleyin ve **Güncellemeyi yükle** düğmesine tıklayın. Paketler SHA-256 ile doğrulanır ve başlatma başarısız olursa otomatik geri alınır.
- **Kaldırma**: `powershell -NoProfile -ExecutionPolicy Bypass -File .\uninstall.ps1` (Windows) veya `sh ./uninstall.sh` (macOS / Linux / WSL2) çalıştırın. Tercihlerinizi korumak için `--keep-settings` ekleyin. Yerel sohbet geçmişi, hesaplar ve diğer eklentiler etkilenmez.

---

<a id="yapilandirma"></a>
## Yapılandırma

Her ayar **Powertools -> Ayarlar** altında canlı olarak uygulanır ve otomatik kaydedilir (**Varsayılanları geri yükle** alt kısımda yer alır).

<details>
<summary><strong>Tüm ayarları, ortam değişkenlerini ve yolları genişlet</strong></summary>

### Arayüz ve Görünüm

| Ayar | Varsayılan | Açıklama |
| --- | --- | --- |
| Powertools'u Etkinleştir | Açık | Ana anahtar; kayıtlı ayarları koruyarak tüm arayüz geliştirmelerini duraklatır |
| Dil | `简体中文` | `Türkçe` dahil 11 arayüz dilinden birini seçin |
| Yerel yazı tipi ve kalınlık | İstemci varsayılanı | Aile veya yerelleştirilmiş ada göre arayıp uygulayın; kalınlık bağımsız ayarlanır |
| Kompakt düzen | Açık | İstemci yazı tipi boyutunu koruyarak satır yüksekliğini (`1.4`) ve blok boşluklarını daraltır |
| Kullanıcı mesaj balonlarını renklendir | Kapalı | Kullanıcı mesajlarına hafif renk tonu ve kenarlık ekler |
| Sohbet taslağını her zaman göster | Açık | Çok turlu sohbetlerde tur gezinme çubuğunu görünür tutar |
| Sohbet değiştirirken Genel Bakış'ı açık tut | Açık | Sohbetler arasında sağdaki Genel Bakış panelinin açık durumunu korur |
| Proje başına sohbet sayısı | `Varsayılan (6)` | Kenar çubuğunda proje başına görünen sohbet sayısını ayarlar (`Varsayılan (6)`, `1-10` veya `Tümünü göster`) |
| Klasörleri kenar çubuğuna bırak | Açık | Yerel klasörleri kenar çubuğuna sürükleyerek proje oluşturun veya açın |
| Kenar çubuğu çalışma kenar ışını | Kapalı | Çalışan kenar çubuğu sohbetlerinin çevresinde akan kenar ışını çizer |
| Kenar çubuğu çalışan sohbetler grubu | Kapalı | Etkin sohbetleri, alt ajanları ve onay uyarılarını kenar çubuğunun üstüne sabitler |
| Görev çubuğu okunmamış rozeti | Açık | Arka plan sohbetleri bittiğinde pencere başlığında `(N)` okunmamış sayacı gösterir |

### Telemetri ve İlerleme

| Ayar | Varsayılan | Açıklama |
| --- | --- | --- |
| Token birimi | `K / M / B (Uluslararası)` | Token ve istek sayıları için `K / M / B` veya `Wan / Yi` birimini seçin |
| Görüntüleme para birimi | `USD ($)` | Tahmini maliyetler için `USD ($)` veya `CNY (¥)` para birimini seçin |
| Bağlam halkası | Açık | Bağlam kullanım halkasını, önbellek yeniden kullanımını ve Orchestrator çubuklarını gösterir |
| Hız ve istatistikler | Açık | Hız göstergesini, oturum telemetrisini ve tahmini maliyeti gösterir |
| Görev ilerlemesi | Açık | Kontrol listesi ilerlemesini, canlı aşamayı ve adım sürelerini gösteren daraltılabilir bölüm |
| Genel Bakış'ta kotayı göster | Kapalı | 5 saatlik ve haftalık kalan kotaları gösteren daraltılabilir bölüm |
| Başlık çubuğu hızlı genel bakış | Kapalı | Sohbetten ayrılmadan 6 sekmeli hızlı pencereyi açan sağ üst başlık düğmesi ekler |
| Yazım kutusu kota halesi | Kapalı | Yazım kutusu çevresinde kalan kotayı saat yönünde çizer (zümrüt, kehribar veya kırmızı) |
| Çalışan yazım kutusu kenar ışını | Kapalı | Çalışırken yazım kutusu çevresinde akıcı kenar ışını canlandırır |
| Alt ajan bağlam ve telemetrisi | Açık | Alt ajan başına model, bağlam, token, önbellek, hız ve maliyet gösterir |
| Tur süresi / Araçları genişlet | Açık | Biten turlarda toplam süreyi gösterir ve tıklamayla araç ayrıntılarını açar |
| Tur alt bilgisi telemetrisi | Kapalı | Yanıt alt bilgisinde tur başına model, önbellek, token ve maliyet gösterir |

### Ortam Değişkenleri ve Yollar

| Ad / Yol | Açıklama |
| --- | --- |
| `ANTIGRAVITY_USER_DATA_DIR` | Yalıtılmış profiller için özel Antigravity kullanıcı veri dizini |
| `ANTIGRAVITY_CLI_DATA_DIR` | Özel `agy` CLI veri dizini (varsayılan `~/.gemini/antigravity-cli`) |
| `ANTIGRAVITY_CDP_PORT_FILE` | `DevToolsActivePort` için açık dosya yolu (`AGY_BROWSER_ACTIVE_PORT_FILE` da desteklenir) |
| `~/.gemini/config/plugins/agy-powertools/` | Kurulu eklenti dosyaları ve çalışma zamanı betikleri |
| `~/.gemini/antigravity/plugin_data/agy-powertools/` | Kayıtlı ayarlar, hesap üst verileri, kota örnekleri ve fiyat önbelleği |

</details>

---

<a id="surum-notlari"></a>
## Sürüm Notları

### v2.17.0
- **Yeni 6. Ayarlar sekmesi «Gelişmiş» (tüm deneysel AI özellikleri varsayılan olarak kapalı ve kullanılmadığında 0 bayt tembel yüklemeli)**:
  - **Düşünme çevirisi (Beta)**: Kutudan çıktığı anda oturum açma gerektirmeyen **Google Çeviri** (`translateHtml` + `gtx` + Microsoft Edge yedeği) ve isteğe bağlı özel AI akış çevirisi sunar; kod bloklarını, URL'leri ve tanımlayıcıları yer tutucu maskelemeyle korur.
  - **Yazım kutusu niyet tahmini (Beta)**: Yanıt bittiğinde ve ana yazım kutusu boş olduğunda sonraki istem önerileri üretir; `Tab` ile kabul edilebilir, yazma veya `Esc` ile anında iptal edilir.
  - **Çok protokollü Özel Sağlayıcılar ve birleşik Model seçimi**: `0600` izinli `ai-providers.json` dosyasında OpenAI uyumlu, OpenAI Responses, Anthropic uyumlu ve Gemini uyumlu uç noktaları yönetir.
- **Sade yazım kutusu göstergeleri ve MD3 Expressive dalgalı kota açılır penceresi**: **Yalnızca simge** ve **Soluk gri** gösterge modları, tek renkli kota halesi tonu ve yazım kutusu kota göstergesi eklendi.
- **Dar pencerelerde Genel Bakış panelini sabitleme**: **Animasyon ve Kenar Çubuğu** altına dar pencerelerde Genel Bakış'ı sabit tutan seçenek eklendi.

Tam sürüm geçmişi için [README_EN.md](../README_EN.md#changelog) sayfasına bakın.

---

## Lisans ve Bağlantılar

- **Lisans**: [MIT License](../LICENSE) (`react-day-picker` ve `date-fns` kullanan özel HextaUI tarih aralığı seçici için bkz. [lib/vendor/NOTICE.txt](../lib/vendor/NOTICE.txt))
- **Hata Bildirimi**: [GitHub Issues](https://github.com/WhiteBr1ck/agy-powertools/issues) (lütfen işletim sistemini, Antigravity sürümünü ve eklenti sürümünü belirtin)
- **Topluluk**: [LINUX DO](https://linux.do/)
