import type { MessageKey } from "./zh.js";
import { applicationsEn } from "./en/applications.js";
import { channelsEn } from "./en/channels.js";
import { codeEn } from "./en/code.js";
import { cognitionEn } from "./en/cognition.js";
import { collaboratorsEn } from "./en/collaborators.js";
import { keychainEn } from "./en/keychain.js";
import { commonEn } from "./en/common.js";
import { common_aEn } from "./en/common_a.js";
import { common_bEn } from "./en/common_b.js";
import { common_dataEn } from "./en/common_data.js";
import { common_hostEn } from "./en/common_host.js";
import { conversationEn } from "./en/conversation.js";
import { executionEn } from "./en/execution.js";
import { libraryEn } from "./en/library.js";
import { localDocsEn } from "./en/localDocs.js";
import { monitorEn } from "./en/monitor.js";
import { projectsEn } from "./en/projects.js";
import { readerEn } from "./en/reader.js";
import { scriptEn } from "./en/script.js";
import { settingsEn } from "./en/settings.js";
import { shellEn } from "./en/shell.js";
import { tasksEn } from "./en/tasks.js";

export const enMessages: Readonly<Record<MessageKey, string>> = {
  ...applicationsEn,
  ...channelsEn,
  ...codeEn,
  ...cognitionEn,
  ...collaboratorsEn,
  ...keychainEn,
  ...commonEn,
  ...common_aEn,
  ...common_bEn,
  ...common_dataEn,
  ...common_hostEn,
  ...conversationEn,
  ...executionEn,
  ...libraryEn,
  ...localDocsEn,
  ...monitorEn,
  ...projectsEn,
  ...readerEn,
  ...scriptEn,
  ...settingsEn,
  ...shellEn,
  ...tasksEn,
};
