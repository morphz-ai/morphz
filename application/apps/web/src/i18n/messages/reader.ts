import { defineMessages } from "../types.js";
import { readerZh } from "./zh/reader.js";
import { readerEn } from "./en/reader.js";

export const readerMessages = defineMessages({
  zh: readerZh,
  en: readerEn,
});
