/* Conservative fallback when the player provides no language for its active audio track.
   Short or mixed transcripts that do not contain enough evidence stay silent. */
(function () {
  'use strict';
  const evidence = {
    en: new Set(('the this that these those there they their them with from your you are have has ' +
      'will would should can could which when where what how why because before after about ' +
      'we he she it is our today hello welcome thank thanks speaking going here world').split(' ')),
    ru: new Set(('это этот эта эти что где как уже для здесь там сейчас сегодня потому почему ' +
      'когда говорю говорим говорит русский меня зовут есть привет спасибо доброе утро ' +
      'или если будет был была очень можно нужно наш наша они который этого').split(' ')),
    uz: new Set(("bu biz siz ular bilan uchun nima qanday qachon hozir bugun kerak mumkin " +
      "mening sizning o'zbek o'zbekcha salom rahmat dunyo bo'ladi yaxshi bo'lgan haqida " +
      "бу биз сиз улар билан учун нима қандай қачон ҳозир бугун керак мумкин " +
      "менинг сизнинг ўзбек ўзбекча салом раҳмат дунё бўлади яхши бўлган ҳақида").split(' '))
  };
  function recognize(transcript) {
    const words = transcript.toLowerCase().replace(/[ʻʼ’‘\x60]/g, "'").match(/[a-zа-яёғқҳў]+(?:'[a-zа-яёғқҳў]+)*/g) || [];
    if (words.length < 3) return null;
    const unique = Array.from(new Set(words));
    const candidates = [];
    for (const lang of Object.keys(evidence)) {
      const count = unique.filter(word => evidence[lang].has(word)).length;
      if (count) candidates.push({lang:lang, count:count});
    }
    if (candidates.length !== 1 || candidates[0].count < 2) return null;
    const lang = candidates[0].lang;
    if (lang === 'en' && /[а-яёғқҳў]/i.test(transcript)) return null;
    if (lang === 'ru' && /[a-zғқҳў]/i.test(transcript)) return null;
    return lang;
  }
  function permit(source, target, transcript) {
    const known = typeof source === 'string' && /^[a-z]{2,3}(?:-|$)/i.test(source) ?
      source.toLowerCase().split('-')[0] : null;
    const track = known && !['und','mul','mis','zxx'].includes(known) ? known : null;
    if (track === target) return 'sameLanguage';
    const heard = recognize(typeof transcript === 'string' ? transcript : '');
    if (heard === target) return 'sameLanguage';
    return track || heard ? 'allow' : 'unknownLanguage';
  }
  window.dubSpeechLanguage = Object.freeze({permit:permit});
})();
