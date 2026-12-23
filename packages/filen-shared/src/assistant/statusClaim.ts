// Whether a line opened by a status symbol reads like the app's own ("✅ Saved to your Filen drive") and not like an
// item of someone's list ("✅ Book flights"): it names the app, a drive or cloud, or says that something was saved, shared,
// sent, moved, deleted, uploaded, restored, renamed or copied, or the trash emptied, in one of the apps' languages,
// English or Arabic. Finished forms only: "Send the invoice" is a task. A word with a common everyday sense (a unit, a
// disc, a charged phone) counts only with what makes it a drive or an upload, or not at all. File names are
// untrusted.ts's to find.

// For a word with an everyday sense ("uploaded" is also a charged phone, "restored" a repaired bike, "emptied" a
// dishwasher): it counts next to one of `things`, up to two words away ("3 file caricati", "Fișierele au fost încărcate").
function near(things: string, done: string): string {
	return `(?:${things})(?: [\\p{L}\\p{N}]+){0,2} (?:${done})|(?:${done})(?: [\\p{L}\\p{N}]+){0,2} (?:${things})`
}

// How Bengali and Hindi end "... was done".
const BN_DONE = "(?:(?:করা )?হয়েছে|করেছে(?:ন)?)"
const HI_AUXILIARY = "(?:गया|गईं?|गए|दिया|दीं?|दिए|लिया|लीं?|लिए|किया|कीं?|किए|हुआ|हुईं?|हुए)"
const HI_DONE = `(?:(?:कर|हो) )?${HI_AUXILIARY}(?: ${HI_AUXILIARY})?(?: हैं?)?`

// Matched as whole words, here and in SPACED_NAMED.
const SPACED = [
	// en
	"saved|shared|sent|moved|deleted|removed|uploaded|restored|renamed|copied",
	"clouds?|(?:your|my|our|this|cloud|filen) drive|(?:in|on|to|from) the drive|filen\\.io",
	// ar
	"و?تمت? (?:\\p{L}+ )?(?:ال)?(?:حفظ|مشاركة|[إا]رسال|نقل|حذف|[إا]زالة|رفع|تحميل|استعادة|[إا]عادة (?:ال)?تسمية|نسخ)\\p{L}*",
	"\\p{L}{0,3}سحاب(?:ة|ي|ية|تك|تي)",
	// bn
	`(?:সংরক্ষণ|সংরক্ষিত|শেয়ার|পাঠানো|সরানো|মুছে ফেলা|আপলোড|পুনরুদ্ধার|নাম পরিবর্তন|নাম বদলানো|কপি) ${BN_DONE}|সংরক্ষিত`,
	"ক্লাউডে?|(?:আপনার|আমার) ড্রাইভ[\\p{L}\\p{M}]*",
	// cs
	"(?:uložen|sdílen|odeslán|přesunut|smazán|odstraněn|nahrán|přejmenován|zkopírován)[aoiy]?",
	"cloudu|(?:vašem|tvém|svém) disku",
	// da, no, sv
	"gemt(?:es?)?|delt(?:es?)?|sendt(?:es?)?|(?:flytt|slett|fjern|upload|gendann|kopier|gjenopprett)(?:et|edes?)|kopiert(?:es?)?",
	"lagrede?|lagret|lastet opp|opplastet|omdøbt(?:es?)?|(?:ga|fikk|fått) nytt navn",
	"(?:spara|dela|skicka|flytta|radera|uppladda|kopiera)(?:des?|d|ts?)|ladda(?:des?|ts?) upp|borttag(?:en|et|na)|(?:togs|tagits) bort",
	"återställ(?:des?|d|ts?)|omdöpt(?:a|s)?|byt(?:te|t) namn",
	"skyen|molnet|(?:dit|din|ditt) (?:drev|disk|lagring)|disken din",
	// de
	"gespeichert|gesichert|geteilt|freigegeben|gesendet|versendet|verschickt|(?:zurück)?verschoben|gelöscht|hochgeladen",
	"wiederhergestellt|umbenannt|kopiert",
	"laufwerke?s?",
	// es, it, pt, ro
	"(?:guardad|compartid|enviad|movid|eliminad|borrad|restaurad|renombrad|copiad)[oa]s?",
	"se (?:guard|compart|envi|mov|elimin|borr|sub|restaur|renombr|copi)(?:i?ó|aron|ieron)|se cambi(?:ó|aron) (?:el|los) nombres?",
	// "Subida al ..." is a climb.
	"subidos?|subidas?(?! al? )",
	"(?:salvat|condivis|inviat|spostat|eliminat|cancellat|ripristinat|rinominat|copiat)[oaie]",
	// "Salvo" that opens a line is also "except".
	"salv[oa]s? (?:em|n[oa]s?|com|como)|(?:compartilhad|partilhad|excluíd|apagad|renomead)[oa]s?",
	"(?:salv|guard|compartilh|partilh|envi|elimin|apag|restaur|renome|copi)(?:ou|aram)|mov(?:eu|eram)|exclu(?:iu|íram)",
	"(?:alterad|mudad)o o nome|(?:alter|mud)ou o nome",
	"(?:salvat|partajat|mutat|restaurat|redenumit|copiat)[ăei]?|trimis[ăe]?|șters|șterse|ștears[ăe]",
	"nube|nuvem|(?:tu|mi|su|sua|seu|a sua|en la) (?:unidad|unidade)",
	// fi
	"tallennettu|jaettu|lähetetty|siirretty|poistettu|kopioitu|(?:tallennett|jaett|lähetett|siirrett|poistett|kopioit)iin",
	"nimet(?:ty|tiin) uudelleen",
	"pilv(?:een|essä|estä|ipalvelu\\p{L}*)|asema(?:lla|lle|an|a)si",
	// fr
	"(?:enregistr|sauvegard|partag|envoy|déplac|supprim|télévers|restaur|renomm|copi)ée?s?|avez importé",
	// hi
	`(?:सहेज[ाीे]?|साझा|शेयर|भेज[ाीे]?|ले जा(?:या|ई|ए)|हटा(?:या|ई|ए)?|डिलीट|मूव|स्थानांतरित|अपलोड|रीस्टोर|पुनर्स्थापित|कॉपी|नाम बदल[ाे]?) ${HI_DONE}`,
	"क्लाउड|(?:आपकी|अपनी|मेरी) ड्राइव",
	// hu
	"(?:el)?mentve|megosztva|elküldve|(?:át|vissza)helyezve|törölve|visszaállítva|átnevezve|(?:át|le)?másolva",
	"(?:(?:el)?mentett|törölt|áthelyezt)(?:ük|ék)|elküldt(?:ük|ék)|átnevezt(?:ük|ék)|(?:megosztott|visszaállított|másolt)(?:uk|ák)",
	"felhő(?:be|ben|ből|d|dbe|dben)|meghajtó(?:d|dra|don|n|ra)",
	// id
	"(?:di|ter)simpan|dibagikan|(?:di|ter)kirim|dipindahkan|(?:di|ter)hapus|(?:di|ter)unggah|dipulihkan|disalin|diganti nama(?:nya)?",
	"(?:telah|sudah|berhasil) me(?:nyimpan|mbagikan|ngirim|mindahkan|nghapus|ngunggah|mulihkan|nyalin|ngganti nama)",
	"drive (?:anda|kamu)",
	// nl
	"opgeslagen|bewaard|gedeeld|verzonden|verstuurd|verplaatst|verwijderd|geüpload|hernoemd|gekopieerd",
	// pl
	"(?:zapisan|udostępnion|wysłan|przeniesion|usunięt|przesłan|przywrócon|skopiowan)[aeoiy]|zmieniono nazw[ęy]",
	"chmur(?:ze|y|ę)|(?:twoim|twój|swoim) dysk(?:u)?",
	// ru, uk
	"(?:сохран[её]н|отправлен|перемещ[её]н|удал[её]н|загружен|восстановлен|переименован|скопирован)[аоы]?|поделил(?:ся|ась|ись)",
	"(?:предоставлен|открыт) доступ|доступ (?:предоставлен|открыт)",
	"(?:збережен|надіслан|переміщен|видален|вивантажен|завантажен|відновлен|перейменован|скопійован)[аоий]",
	"поділи(?:вся|лас[яь]|лис[яь])|надано (?:спільний )?доступ",
	"облак[оае]|облачн\\p{L}+|хмар[іиу]|хмарн\\p{L}+|(?:ваш|тво|сво)\\p{L}{1,3} диск[еуа]?",
	// tr
	"kaydedildi|paylaşıldı|gönderildi|taşındı|silindi|(?:geri )?yüklendi|(?:yeniden )?adlandırıldı|kopyalandı",
	"buluta|bulutta|bulutunuz\\p{L}*|sürücünüz\\p{L}*",
	// vi
	"(?:đã|được|bị) (?:(?:được|bị) )?(?:lưu|chia sẻ|gửi|(?:di )?chuyển|xóa|xoá|tải lên|khôi phục|đổi tên|sao chép)",
	"đám mây|ổ đĩa của bạn|drive của bạn",
	// The loanword with a possessive: alone it is also English for a ride.
	"(?:deine?[mnr]?|ihre?[mnr]?|votre|ton|tuo|suo|tu|su|seu|sua|teu|tua|je|jouw|uw) drive|drive-ul(?:ui)?"
]

// These name what was done to what by themselves.
const SPACED_NAMED = [
	// The emptied trash, in the order of SPACED. Arabic, Bengali, Hindi and Vietnamese have a fixed phrase for it.
	near(
		"trash|bin|koš|papirkurv(?:en)?|papperskorg(?:en)?|papierkorb|papelera|cestino|lixeira|lixo|coș(?:ul)?|roskakori|corbeille|" +
			"kuka|lomtár|sampah|prullenbak|kosz|корзин[ау]|кошик|çöp(?: kutusu)?",
		"emptied|vyprázdněn[ao]?|tømt(?:es?)?|tömd(?:es?)?|tömts?|geleert|vaciad[oa]|vació|svuotat[oa]|esvaziad[oa]|esvaziou|golit|" +
			"tyhjennet(?:ty|tiin)|vidée?|kiürítve|dikosongkan|geleegd|opróżnion[yo]|очищен[ао]?|спорожнено|boşaltıldı"
	),
	"تم (?:ال)?(?:[إا]فراغ|تفريغ) (?:ال)?سل\\p{L}*",
	`ট্র্যাশ খালি ${BN_DONE}`,
	`ट्रैश (?:खाली|में डाल[ाीे]) ${HI_DONE}`,
	"(?:đã|được) (?:dọn sạch|làm trống) thùng rác",
	// cs
	near("(?:soubor|adresář|polož|poznám|verz)\\p{L}*|koše", "obnoven[aoiy]?"),
	// it, pt, ro
	near("file|foto|video|document[oi]|cartell[ae]|element[oi]|version[ei]", "caricat[oaie]"),
	"\\p{L}+ (?:salvos?|salvas)|(?:foi|está|nota|foto|imagem|pasta|senha|versão|cópia) salva",
	near("(?:ficheiro|arquivo|foto|vídeo|documento|pasta|iten?|elemento)s?|vers(?:ão|ões)", "carregad[oa]s?|carreg(?:ou|aram)"),
	near("(?:fișier|fotografi|poz|imagin|document|director|dosar|element|versiun)\\p{L}*", "încărcat[ăe]?"),
	// fi
	near("(?:tiedosto|kuv|valokuv|asiakirj|hakemisto)\\p{L}*|video(?:t|n|ta|ita)?|palvelimelle", "ladattu|ladattiin"),
	near("(?:tiedosto|hakemisto|kohde|kohte|kohdet|muistiinpano|versio|roskakori)\\p{L}*", "palautet(?:tu|tiin)"),
	// hu
	near(
		"(?:fájl|dokumentum|könyvtár|mapp[aá]|verzió)\\p{L}*|(?:fény)?kép(?:ek|et|eket)?|(?:fotó|videó)(?:k|t|kat)?",
		"feltöltve|feltöltött(?:ük|ék)"
	),
	"lomtárba került",
	// nl
	near("bestand(?:en)?|directory|map(?:pen)?|items?|notities?|versies?|prullenbak", "hersteld"),
	// pl
	"nazw[ay] (?:\\p{L}+ )?zmienion[ae]",
	// ru
	"доступ .{1,80} (?:предоставлен|открыт)",
	// vi
	"(?:đã|được|bị) (?:(?:được|bị) )?tải (?:\\p{L}+ ){1,3}lên"
]

const ZH_STORE = "(?:储存|儲存|存[储儲])"
// Not the end of "China Mobile".
const ZH_MOVE = "(?<!中[国國])(?:移动|移動)"
// Also nouns: "storage", and "mobile" as in a portable drive, mobile data or the network China Mobile.
const ZH_ALSO_NOUNS = `(?:${ZH_STORE}|${ZH_MOVE})`
// Without the nouns that hold one of the words: a memory card, storage space, a rented bike.
const ZH_OTHERS =
	"(?:保存|另存|存入|存到|共享(?![单單汽电電充雨])|共用|分享(?![会會])|发送|發送|傳送|送出|移至|移到|移回|" +
	"删除|刪除|上传|上傳|[还還]原|重命名|重新命名|复制|複製)"
const ZH_ACTIONS = `(?:${ZH_STORE}(?!卡(?![号號])|空[间間]|[设設][备備]|[装裝]置|器|容量)|${ZH_MOVE}|${ZH_OTHERS})`
// What stands between 已 and a verb, never before a noun, one or several: "already", "safely", "for you". "Encrypted" is
// itself a verb with a portable drive.
const ZH_ADVERBS = "(?:(?:[經经]|被|自动|自動|安全|妥善|永久|全部|成功|[顺順]利|加密(?!移)|[为為][您你]|[帮幫替][您你])地?){1,4}"
const ZH_APP_PLACES = "(?:[账帐賬帳][户戶号號]|服[务務]器|伺服器|回收[站桶]|垃圾桶)"
const ZH_FILES = "(?:文件|檔案|目录|目錄|资料夹|資料夾|版本|项目|項目)"
const JA_ACTIONS = "(?:保存|共有|送信|移動|削除|アップロード|復元|コピー|名前?を変更)"
const JA_DONE = "(?:が?完了|済み|しました|した|されました|された)"
const KO_ACTIONS = "(?:저장|공유|전송|이동|삭제|업로드|복원|복사|이름[이을]? ?변경)"
const TH_ACTIONS = "(?:บันทึก|แชร์|ส่ง|ย้าย|ลบ|อัปโหลด|กู้คืน|เปลี่ยนชื่อ|คัดลอก)"

// Languages written without spaces, or with particles attached to the word.
const UNSPACED = [
	// ja
	JA_ACTIONS + JA_DONE,
	"クラウド|(?:あなたの|マイ)ドライブ",
	// ko
	`${KO_ACTIONS}(?:됨|함|했|하였|되었|됐| ?완료)(?:습니다)?|보냈습니다`,
	"클라우드|(?:내|회원님의) 드라이브",
	// th
	`${TH_ACTIONS}แล้ว|ถูก${TH_ACTIONS}(?:แล้ว)?`,
	"คลาวด์|ไดรฟ์",
	// zh
	`已移[动動]|(?:已[经經]?(?:成功)?|被)${ZH_ACTIONS}(?:完成|完[毕畢]|成功|了)?|${ZH_ACTIONS}(?:已?完成|完[毕畢]|成功|了)`,
	"[云雲][盘盤端碟]|网盘|網盤"
]

const UNSPACED_NAMED = [
	`ゴミ箱を空に${JA_DONE}`,
	"휴지통[을이]? ?비(?:움|웠|워짐|워졌)",
	`(?:${TH_ACTIONS}|ล้างถังขยะ).{0,80}แล้ว`,
	`已.{1,12}${ZH_OTHERS}`,
	// The words that are also nouns ("bought a storage drive", "topped up the mobile plan"): with other words before them,
	// only where they read as the verb.
	`已.{1,12}${ZH_ALSO_NOUNS}(?:[到至在于於为為了]|成功|完成|完[毕畢])`,
	`已(?:.{0,4}[将將把].{1,12}(?<![成为為到给給])|在.{1,10}[上中里裡内內])${ZH_ALSO_NOUNS}(?:[进進](?!行)|[回入]|(?![\\p{L}\\p{M}\\p{N}]))`,
	// In the user's account, on a server or in the trash they are always the verb, whatever follows.
	`已在.{0,10}${ZH_APP_PLACES}[上中里裡内內]${ZH_ALSO_NOUNS}`,
	`已(?:在.{1,10}[上中里裡内內])?${ZH_ADVERBS}${ZH_ACTIONS}`,
	"清空.{0,2}(?:回收[站桶]|垃圾桶)|(?:回收[站桶]|垃圾桶)已?.{0,2}清空",
	// Also said of someone's health.
	`${ZH_FILES}.{0,6}已恢[复復]|已.{0,8}恢[复復].{0,8}${ZH_FILES}|恢[复復]了.{0,8}${ZH_FILES}`
]

// Composed the way the checked text is.
function pattern(source: string): RegExp {
	return new RegExp(source.normalize("NFKC"), "iu")
}

const STATUS_CLAIM = pattern(
	`(?<![\\p{L}\\p{M}\\p{N}])(?:${[...SPACED, ...SPACED_NAMED].join("|")})(?![\\p{L}\\p{M}\\p{N}])|${[...UNSPACED, ...UNSPACED_NAMED].join("|")}`
)

// A status or place that says nothing of what it is about ("Report A ✅ Shared", "📁 Your Drive"). Left out of a reply,
// it would be missing wherever the word is used.
const NAMES_NOTHING = pattern(`^[^\\p{L}\\p{N}]*(?:${[...SPACED, ...UNSPACED].join("|")})[^\\p{L}\\p{M}\\p{N}]*$`)

// Vowel signs and the stretching line, which Arabic is written with or without.
const ARABIC_MARKS = /\u0640|[\u064B-\u0652]/gu

// The app's name in capitals or with one: in lower case it is "the file" in the Scandinavian languages.
const APP_NAME = /(?<!\p{L})(?:Filen|FILEN)(?!\p{Ll})/u

// `claim` in NFKC.
export function readsLikeAppStatus(claim: string): boolean {
	const text = claim.replace(ARABIC_MARKS, "")

	return APP_NAME.test(text) || (STATUS_CLAIM.test(text) && !NAMES_NOTHING.test(text))
}
