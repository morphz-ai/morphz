import { platformSchemaSql } from "../../packages/platform/src/schema.js";

// Historical catalog identities on main. Keep these fixed, so reconstructing
// a fixture with any future change to historical DDL fails the hash checks.
export const platformV25Hash =
  "a89e1cf1ee74728fd688636658b95b1b68bb400206737edf4dc255880ea81043";
export const platformV24Hash =
  "9df30a905686c17d8f64a676171d09790b71bed03cbd118f6b97c3da25648c91";
export const platformV23Hash =
  "1640f92831e9016488ce209c0070d8e62b3c6dabaf00d53ff93325ad8ecda4d9";
export const platformV22Hash =
  "aeb02f54e98efd75fbf535e10659e0e46c8f4d4e12e04d3869c61ed8e4023879";
export const platformV21Hash =
  "5c5aa4f852e4940c2e641d24c4f351d1dbd0ef4f5dcd035a255a257119ce2efb";
export const platformV20Hash =
  "d9f8e72d1e8361c0f321d62809a336f46fd02119de085a7b6b62103136479bee";
export const platformV19Hash =
  "add995a87ce34d1e0b25861d6c7950f2c3c5524816ae8a93b6da5a2c61aa3bda";
export const platformV18Hash =
  "6291620342bd9f843ea75abbc3ac325d6f2337cb4f918075c479f490368b42a2";
export const platformV17Hash =
  "704904bf2c4861c6a32f4799dd5998f16fd13e64e0e8dc86524ec4f751131782";
export const platformV16Hash =
  "15599c5182701ae89ba9983f56892d74be453816148c3c7db3f4c39d3d356c91";
export const platformV15Hash =
  "f5f66d000d44b700ec504d13421928d487d783170a0852e52224fae7f9aebba7";
export const platformV14Hash =
  "69621c9d8c9478f2337f974146cc8e6ccfb86ecc31296d95b579ecf878f9cb02";
export const platformV13Hash =
  "56d23dce974a4ed831b424985a87014ad98113d4cc42262b808f4d9061ab269a";

export const platformV32Hash =
  "63a02980a9ff4448ad4bb81568cb996ba386ac1b35bd74619e6aa5a48d51a413";
export const platformV31Hash =
  "2388fc825aa8d9740a0bb3c89a64699239b001c2a97fb1e7a09b576d39c6bb36";
export const platformV30Hash =
  "793fc10d268386daabab43f8295a9038a8459d2d10b4ec8731f1131e622d66c4";
export const platformV29Hash =
  "8fad946699c0962c41cd835c62c90c96029d961ae04c31c777d003ebc1ad326d";
export const platformV28Hash =
  "67af9e37d7727ae10690abfe5e962d5590778dab65d912edbb4ae82080b1a87f";
export const platformV26Hash = "ebb2662a4a13409f26c8e8b9cca2e70734bffbfdca2e88c963d2312f06548d70";
export const platformV32Sql = platformSchemaSql.split(
  "\n\n-- BEGIN cognitive-app-blobs-v33",
)[0]!;
export const platformV30Sql = platformV32Sql
  .replace(
    "byte_length BIGINT NOT NULL CHECK (byte_length BETWEEN 1 AND 4000000),",
    "byte_length BIGINT NOT NULL CHECK (byte_length BETWEEN 1 AND 1000000),",
  )
  .replace(
    "subject_kind TEXT NOT NULL CHECK (subject_kind IN ('owner','member','shared_member','external_peer','channel_group')),",
    "subject_kind TEXT NOT NULL CHECK (subject_kind IN ('owner','member','family_member','external_peer','channel_group')),",
  )
  .replace(
    "scope TEXT NOT NULL CHECK (scope IN ('owner_dm','shared_dm','external_dm','group')),",
    "scope TEXT NOT NULL CHECK (scope IN ('owner_dm','family_dm','family_group','external_dm','group')),",
  );
export const platformV29Sql = platformV30Sql.split("\n\n-- BEGIN content-tags-v30")[0]!;
export const platformV28Sql = platformV29Sql
  .split("\n\n-- BEGIN shared-agent-v29")[0]!
  .replace(
    "\n  account_role TEXT NOT NULL DEFAULT 'owner' CHECK (account_role IN ('owner','shared_invitee')),\n  bound_member_id TEXT,",
    "",
  );
export const platformV26Sql = platformV28Sql.split("\n\n-- BEGIN object-origin-v27")[0]!;
export const platformV25Sql = platformV26Sql.replace(
  /\n\n-- BEGIN cognitive-app-sdk-v1-v26\n[\s\S]*?-- END cognitive-app-sdk-v1-v26\n?$/,
  "",
);
export const platformV24Sql = platformV25Sql.replaceAll(
  "assignee_id TEXT,",
  "assignee_id TEXT NOT NULL,",
);

export const platformV23Sql = platformV24Sql
  .replace(
    /\n\n-- BEGIN collaborator-outbound-invocations-v24\n[\s\S]*?-- END collaborator-outbound-invocations-v24\n?$/,
    "",
  )
  .replace(/\n  outbound_driver TEXT[\s\S]*?  outbound_config_json TEXT,/, "");

export const platformV22Sql = platformV23Sql.replace(
  /\n\n-- BEGIN collaborators-and-api-tokens-v23\n[\s\S]*?-- END collaborators-and-api-tokens-v23\n?$/,
  "",
);

export const platformV21Sql = platformV22Sql
  .replace(
    /\n\n-- BEGIN work-relations-graph-v22\n[\s\S]*?-- END work-relations-graph-v22\n?$/,
    "",
  )
  .replace(
    "kind TEXT NOT NULL CHECK (kind IN ('references','supports','contradicts','extends','derives_from','uses','produces')),\n  reason TEXT CHECK (reason IS NULL OR length(reason) BETWEEN 1 AND 500),\n  created_by_principal_id TEXT NOT NULL,\n  created_by_actant_id TEXT NOT NULL,\n  created_at TEXT NOT NULL,\n  updated_at TEXT NOT NULL,",
    "kind TEXT NOT NULL CHECK (kind IN ('references','uses','produces')),\n  created_by_principal_id TEXT NOT NULL,\n  created_by_actant_id TEXT NOT NULL,\n  created_at TEXT NOT NULL,",
  );

export const platformV20Sql = platformV21Sql
  .replace(
    /\n\n-- BEGIN writing-source-app-v21\n[\s\S]*?-- END writing-source-app-v21\n?$/,
    "",
  )
  .replace(/,\n  source_app_id TEXT/, "");

export const platformV19Sql = platformV20Sql.replace(
  /\n\n-- BEGIN library-hardening-v20\n[\s\S]*?-- END library-hardening-v20\n?$/,
  "",
);

export const platformV18Sql = platformV19Sql
  .replace(
    /\n\n-- BEGIN library-star-v19\n[\s\S]*?-- END library-star-v19\n?$/,
    "",
  )
  .replace(/,\n  starred_at TEXT/, "");

export const platformV17Sql = platformV18Sql
  .replace(
    /\n-- BEGIN library-lifecycle-v18\n[\s\S]*?-- END library-lifecycle-v18\n?$/,
    "",
  )
  .replace(
    /,\n  content_revision BIGINT NOT NULL DEFAULT 0 CHECK \(content_revision >= 0\)/,
    "",
  )
  .replace(
    /,\n  archived_at TEXT,\n  deleted_at TEXT,\n  pinned_at TEXT,\n  author_kind TEXT NOT NULL DEFAULT 'human' CHECK \(author_kind IN \('human','agent','imported'\)\),\n  source_task_id TEXT,\n  preview_excerpt TEXT CHECK \(preview_excerpt IS NULL OR length\(preview_excerpt\) <= 240\),\n  byte_length BIGINT NOT NULL DEFAULT 0 CHECK \(byte_length >= 0\)/,
    ",\n  deleted_at TEXT",
  );

export const platformV16Sql = platformV17Sql
  .replace(
    /\n-- BEGIN projects-hub-v17\n[\s\S]*?-- END projects-hub-v17\n?$/,
    "",
  )
  .replace(
    /,\n  description TEXT CHECK \(description IS NULL OR length\(description\) BETWEEN 1 AND 500\),\n  instructions TEXT CHECK \(instructions IS NULL OR length\(instructions\) BETWEEN 1 AND 12000\),\n  context_mode TEXT NOT NULL DEFAULT 'shared' CHECK \(context_mode IN \('shared', 'isolated'\)\)/,
    "",
  );

export const platformV15Sql = platformV16Sql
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
