import { platformSchemaSql } from "../../packages/platform/src/schema.js";

// Historical catalog identities on main. Keep these fixed, so reconstructing
// a fixture with any future change to historical DDL fails the hash checks.
export const platformV14Hash =
  "69621c9d8c9478f2337f974146cc8e6ccfb86ecc31296d95b579ecf878f9cb02";
export const platformV13Hash =
  "56d23dce974a4ed831b424985a87014ad98113d4cc42262b808f4d9061ab269a";

export const platformV14Sql = platformSchemaSql.replace(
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
