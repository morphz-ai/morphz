import { commonMessages } from "./common.js";
import { common_dataMessages } from "./common_data.js";
import { common_hostMessages } from "./common_host.js";
import { common_aMessages } from "./common_a.js";
import { common_bMessages } from "./common_b.js";
import { shellMessages } from "./shell.js";
import { conversationMessages } from "./conversation.js";
import { tasksMessages } from "./tasks.js";
import { libraryMessages } from "./library.js";
import { projectsMessages } from "./projects.js";
import { executionMessages } from "./execution.js";
import { settingsMessages } from "./settings.js";
import { collaboratorsMessages } from "./collaborators.js";
import { channelsMessages } from "./channels.js";
import { readerMessages } from "./reader.js";
import { scriptMessages } from "./script.js";
import { codeMessages } from "./code.js";
import { monitorMessages } from "./monitor.js";
import { cognitionMessages } from "./cognition.js";
import { applicationsMessages } from "./applications.js";

export const zhMessages = {
  ...commonMessages.zh,
  ...common_dataMessages.zh,
  ...common_hostMessages.zh,
  ...common_aMessages.zh,
  ...common_bMessages.zh,
  ...shellMessages.zh,
  ...conversationMessages.zh,
  ...tasksMessages.zh,
  ...libraryMessages.zh,
  ...projectsMessages.zh,
  ...executionMessages.zh,
  ...settingsMessages.zh,
  ...collaboratorsMessages.zh,
  ...channelsMessages.zh,
  ...readerMessages.zh,
  ...scriptMessages.zh,
  ...codeMessages.zh,
  ...monitorMessages.zh,
  ...cognitionMessages.zh,
  ...applicationsMessages.zh,
};

export type MessageKey = keyof typeof zhMessages;

export const enMessages: Readonly<Record<MessageKey, string>> = {
  ...commonMessages.en,
  ...common_dataMessages.en,
  ...common_hostMessages.en,
  ...common_aMessages.en,
  ...common_bMessages.en,
  ...shellMessages.en,
  ...conversationMessages.en,
  ...tasksMessages.en,
  ...libraryMessages.en,
  ...projectsMessages.en,
  ...executionMessages.en,
  ...settingsMessages.en,
  ...collaboratorsMessages.en,
  ...channelsMessages.en,
  ...readerMessages.en,
  ...scriptMessages.en,
  ...codeMessages.en,
  ...monitorMessages.en,
  ...cognitionMessages.en,
  ...applicationsMessages.en,
};
