/** The languages a message can be drafted in, by code, as the box lists them. Pure; read by the page, so it holds no word lists. */
export const LANGUAGE_NAME: Readonly<Record<string, string>> = {
  en: "English", ar: "Arabic", bg: "Bulgarian", zh: "Chinese", hr: "Croatian", cs: "Czech", da: "Danish", nl: "Dutch", et: "Estonian", fi: "Finnish", fr: "French", de: "German", el: "Greek",
  he: "Hebrew", hi: "Hindi", hu: "Hungarian", id: "Indonesian", it: "Italian", ja: "Japanese", ko: "Korean", lv: "Latvian", lt: "Lithuanian", nb: "Norwegian", pl: "Polish", pt: "Portuguese",
  ro: "Romanian", sr: "Serbian", sk: "Slovak", sl: "Slovenian", es: "Spanish", sv: "Swedish", th: "Thai", tr: "Turkish", uk: "Ukrainian", vi: "Vietnamese",
};
export const LANGUAGES = Object.keys(LANGUAGE_NAME);
