/** 只查英文。不在表里的小写词画红线；首字母大写的专名跳过。 */

const WORDS = new Set(
  `the of and to a in is it you that he was for on are as with his they be at one have this from or had by hot but some what there we can out other were all your when up use word how said an each she which do their time if will way about many then them would write like so these her long make thing see him two has look more day could go come did number sound no most people my over know water than call first who may down side been now find any new work part take get place made live where after back little only round man year came show every good me give our under name very through just form sentence great think say help low line differ turn cause much mean before move right boy old too same tell does set three want air well also play small end put home read hand port large spell add even land here must big high such follow act why ask men change went light kind off need house picture try us again animal point mother world near build self earth father head stand own page should country found answer school grow study still learn plant cover food sun four between state keep eye never last let thought city tree cross farm hard start might story saw far sea draw left late run don't while press close night real life few north open seem together next white children begin got walk example ease paper group always music those both mark often letter until mile river car feet care second book carry took science eat room friend began idea fish mountain stop once base hear horse cut sure watch color face wood main enough plain girl usual young ready above ever red list though feel talk bird soon body dog family direct pose leave song measure door product black short numeral class wind question happen complete ship area half rock order fire south problem piece told knew pass since top whole king space heard best hour better true during hundred five remember step early hold west ground interest reach fast verb sing listen six table travel less morning ten simple several vowel toward war lay against pattern slow center love person money serve appear road map rain rule govern pull cold notice voice unit power town fine certain fly fall lead cry dark machine note wait plan figure star box noun field rest correct able pound done beauty drive stood contain front teach week final gave green oh quick develop ocean warm free minute strong special mind behind clear tail produce fact street inch lot nothing course stay wheel full force blue object decide surface deep moon island foot yet busy test record boat common gold possible plane age dry wonder laugh thousand ago ran check game shape equate hot miss brought heat verb snow tire bring yes distant fill east paint language among`.split(
    /\s+/,
  ),
)

/** 常见中文错词。没有系统中文词典时也能划出这几条。 */
const ZH_TYPOS = ['做为', '其它', '部份', '定单', '帐号', '登陆网站', '既使', '题纲', '松驰', '针贬', '凑和', '一愁莫展', '再接再励', '走头无路', '甘败下风', '名符其实', '默守成规', '如法泡制', '谈笑风声', '一股作气', '委屈求全', '人情事故', '迫不急待', '金榜提名', '黄梁美梦', '不记其数', '死皮癞脸', '食不裹腹', '滥芋充数', '世外桃园']

export function zhMisses(text: string): { start: number; end: number }[] {
  const out: { start: number; end: number }[] = []
  for (const word of ZH_TYPOS) {
    let from = 0
    while (from < text.length) {
      const i = text.indexOf(word, from)
      if (i < 0) break
      out.push({ start: i, end: i + word.length })
      from = i + word.length
    }
  }
  return out
}

export function englishMisses(text: string): { start: number; end: number }[] {
  const out: { start: number; end: number }[] = []
  const re = /[A-Za-z][A-Za-z']{2,}/g
  let m: RegExpExecArray | null
  while ((m = re.exec(text))) {
    const w = m[0].replace(/'+$/g, '')
    if (!w || w.length < 3) continue
    const lower = w.toLowerCase()
    if (w[0] === w[0].toUpperCase() && w.slice(1) === lower.slice(1) && w[0] !== w[0].toLowerCase()) continue
    if (WORDS.has(lower)) continue
    out.push({ start: m.index, end: m.index + w.length })
  }
  return out
}
