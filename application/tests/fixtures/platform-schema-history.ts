import { platformSchemaSql } from "../../packages/platform/src/schema.js";

// Historical catalog identities on main. Keep these fixed, so reconstructing
// a fixture with any future change to historical DDL fails the hash checks.
export const platformV15Hash =
  "f5f66d000d44b700ec504d13421928d487d783170a0852e52224fae7f9aebba7";
export const platformV14Hash =
  "69621c9d8c9478f2337f974146cc8e6ccfb86ecc31296d95b579ecf878f9cb02";
export const platformV13Hash =
  "56d23dce974a4ed831b424985a87014ad98113d4cc42262b808f4d9061ab269a";

export const platformV15Sql = platformSchemaSql
  .replace(
    /\n-- BEGIN tasks-collaboration-v16\n[\s\S]*?-- END tasks-collaboration-v16\n?$/,
    "",
  )
  .replace(
    /,\n  assignment TEXT NOT NULL DEFAULT 'proposed' CHECK \(assignment IN \('proposed','accepted','declined'\)\)/,
    "",
  )
  .replace(
    /,\n  delivery TEXT NOT NULL DEFAULT 'none' CHECK \(delivery IN \('none','ready','accepted'\)\)/,
    "",
  )
  .replace(/,\n  scheduled_for TEXT,\n  snooze_until TEXT/g, "")
  .replace(/,\n  origin_thread_id TEXT/, "")
  .replace(
    /,\n  kind TEXT NOT NULL DEFAULT 'result' CHECK \(kind IN \('result','comment','decline_redirect','review_accept','review_reject','agent_update'\)\)/,
    "",
  );

export const platformV14Sql = platformV15Sql.replace(
  /\n-- BEGIN web-search-settings-v15\n[\s\S]*?-- END web-search-settings-v15\n?$/,
  "",
);
export const platformV13Sql = platformV14Sql
  .replace(
    /\n-- BEGIN dialogue-channels-v14\n[\s\S]*?-- END dialogue-channels-v14\n?$/,
    "",
  )
  .replace(
    /,\n  channels_revision BIGINT NOT NULL DEFAULT 0 CHECK \(channels_revision >= 0\)/,
    "",
  );
