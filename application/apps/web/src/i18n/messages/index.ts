import { registerEnMessages } from "../locale-store.js";
import { enMessages } from "./en.js";
import { zhMessages, type MessageKey } from "./zh.js";

registerEnMessages(enMessages);

export { zhMessages, enMessages, type MessageKey };
