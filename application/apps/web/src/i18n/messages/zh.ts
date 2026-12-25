import { applicationsZh } from "./zh/applications.js";
import { channelsZh } from "./zh/channels.js";
import { codeZh } from "./zh/code.js";
import { cognitionZh } from "./zh/cognition.js";
import { collaboratorsZh } from "./zh/collaborators.js";
import { keychainZh } from "./zh/keychain.js";
import { commonZh } from "./zh/common.js";
import { common_aZh } from "./zh/common_a.js";
import { common_bZh } from "./zh/common_b.js";
import { common_dataZh } from "./zh/common_data.js";
import { common_hostZh } from "./zh/common_host.js";
import { conversationZh } from "./zh/conversation.js";
import { executionZh } from "./zh/execution.js";
import { libraryZh } from "./zh/library.js";
import { localDocsZh } from "./zh/localDocs.js";
import { monitorZh } from "./zh/monitor.js";
import { projectsZh } from "./zh/projects.js";
import { readerZh } from "./zh/reader.js";
import { scriptZh } from "./zh/script.js";
import { settingsZh } from "./zh/settings.js";
import { shellZh } from "./zh/shell.js";
import { tasksZh } from "./zh/tasks.js";

export const zhMessages = {
  ...applicationsZh,
  ...channelsZh,
  ...codeZh,
  ...cognitionZh,
  ...collaboratorsZh,
  ...keychainZh,
  ...commonZh,
  ...common_aZh,
  ...common_bZh,
  ...common_dataZh,
  ...common_hostZh,
  ...conversationZh,
  ...executionZh,
  ...libraryZh,
  ...localDocsZh,
  ...monitorZh,
  ...projectsZh,
  ...readerZh,
  ...scriptZh,
  ...settingsZh,
  ...shellZh,
  ...tasksZh,
};

export type MessageKey = keyof typeof zhMessages;
