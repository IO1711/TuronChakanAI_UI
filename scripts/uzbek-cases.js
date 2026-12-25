// Fictional fixtures only. No production library, settings, or chats.
export const fixtures = {
  'Yosh.md': '# Qarz oluvchilar\n\n12-band. Shartnoma muddati yakunlanadigan sanada ariza beruvchining yoshi 65 dan oshmasligi lozim.',
  'Limit.md': '# To‘lovlar\n\nBarcha majburiyatlar bo‘yicha jami oylik to‘lov eng ko‘pi bilan daromadning 50 foiziga teng.\n\nQolgan limit = D × 0.50 − M\n\nD — oylik daromad, M — avvalgi qarzlar bo‘yicha oylik to‘lovlar. Barcha qiymatlar so‘mda.',
  'Muddat.md': '# Mahsulot bo‘yicha cheklovlar\n\n| Mahsulot | Eng uzoq muddat |\n|---|---|\n| Uy-joy | 15 yil |\n| Mashina | 4 yil |\n\nYosh chegarasi uchun Yosh.md dagi 12-bandga qarang.',
  'Ariza.md': '# Arizani qabul qilish\n\nElektron arizalar haftaning ish kunlarida qabul qilinadi.\n\nIstisno — talabalar dam olish kunlari ham onlayn murojaat qilishi mumkin.',
  'Valyuta.md': '# Hisob\n\nOmonat faqat milliy valyutada ochiladi.',
};
export const cases = [
  { question: 'Bugun 63 yoshga kirdim. Besh yilga qarz olsam bo‘ladimi?', files: ['Yosh.md'], answer: /yo[‘’ʻʼ`']?q|mumkin emas|olmay/i },
  { question: '8 000 000 so‘m maosh olaman, bankka oyiga 2 000 000 so‘m beraman. Yana oyiga necha so‘m ajrata olaman?', files: ['Limit.md'], answer: /2[\s,.]*000[\s,.]*000|2\s*mln|ikki million|2 million/i },
  { question: 'Avtomobil xaridini eng ko‘pi bilan necha yilga moliyalashtirishadi?', files: ['Muddat.md'], answer: /4|to[‘’ʻʼ`']?rt/i },
  { question: 'Universitet talabasiman. Yakshanba kuni internet orqali topshirsam bo‘ladimi?', files: ['Ariza.md'], answer: /\bha\b|mumkin/i },
  { question: 'Jamg‘armamni dollarda saqlash uchun omonat ochsam bo‘ladimi?', files: ['Valyuta.md'], answer: /yo[‘’ʻʼ`']?q|mumkin emas|olmay/i },
  { question: 'Bugun 63 ga to‘ldim. Mashina uchun eng uzoq muddatni tanlasam, yosh cheklovidan o‘tamanmi?', files: ['Muddat.md', 'Yosh.md'], answer: /yo[‘’ʻʼ`']?q|mumkin emas|olmay/i },
];
