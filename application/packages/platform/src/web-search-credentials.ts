import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  randomBytes,
} from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  linkSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  webSearchApiKeySchema,
  type WebSearchProvider,
} from "../../core/src/web-search-settings.js";

type Owner = {
  tenantId: string;
  principalId: string;
  provider: WebSearchProvider;
};

export class WebSearchCredentialUnavailable extends Error {
  constructor() {
    super("当前中心无法保存或读取搜索 API Key。请检查中心凭据配置。");
  }
}

/** The Platform master key stays outside the database. Open it lazily: reading
 * settings, toggling, and anonymous search need no key file or crypto state. */
export class WebSearchCredentials {
  private key?: Buffer;
  constructor(
    private readonly directory?: string,
    private readonly sharedKey?: string,
  ) {}

  get available() {
    return this.sharedKey === undefined
      ? this.directory !== undefined
      : /^[0-9a-f]{64}$/i.test(this.sharedKey);
  }

  private master(create: boolean) {
    if (this.key) return this.key;
    if (!this.available) throw new WebSearchCredentialUnavailable();
    if (this.sharedKey !== undefined)
      return (this.key = Buffer.from(this.sharedKey, "hex"));
    const path = join(this.directory!, "web-search-credentials.key");
    const read = () => {
      const file = openSync(
        path,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
      try {
        const info = fstatSync(file);
        if (
          !info.isFile() ||
          info.size !== 32 ||
          (process.platform !== "win32" &&
            ((info.mode & 0o077) !== 0 || info.uid !== process.getuid?.()))
        )
          throw new WebSearchCredentialUnavailable();
        const key = readFileSync(file);
        if (key.length !== 32) throw new WebSearchCredentialUnavailable();
        return key;
      } finally {
        closeSync(file);
      }
    };
    try {
      try {
        return (this.key = read());
      } catch (error) {
        if (!create || (error as NodeJS.ErrnoException).code !== "ENOENT")
          throw error;
      }
      // Publish only a complete, synced file, without overwriting a key
      // concurrently created by another Host for the same SQLite center.
      const temporary = path + "." + randomBytes(8).toString("hex");
      const file = openSync(temporary, "wx", 0o600);
      try {
        try {
          writeFileSync(file, randomBytes(32));
          fsyncSync(file);
        } finally {
          closeSync(file);
        }
        try {
          linkSync(temporary, path);
          if (process.platform !== "win32") {
            const directory = openSync(this.directory!, "r");
            try {
              fsyncSync(directory);
            } finally {
              closeSync(directory);
            }
          }
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        }
      } finally {
        unlinkSync(temporary);
      }
      return (this.key = read());
    } catch {
      throw new WebSearchCredentialUnavailable();
    }
  }

  private derive(purpose: "seal" | "command", create: boolean) {
    return createHmac("sha256", this.master(create))
      .update("morphz:platform:web-search:v1:" + purpose)
      .digest();
  }

  private owner(owner: Owner) {
    return JSON.stringify([
      "morphz:platform:web-search:v1",
      owner.tenantId,
      owner.principalId,
      owner.provider,
    ]);
  }

  seal(owner: Owner, apiKey: string) {
    const nonce = randomBytes(12);
    const cipher = createCipheriv(
      "aes-256-gcm",
      this.derive("seal", true),
      nonce,
    );
    cipher.setAAD(Buffer.from(this.owner(owner)));
    const bytes = Buffer.concat([
      cipher.update(webSearchApiKeySchema.parse(apiKey), "utf8"),
      cipher.final(),
    ]);
    return Buffer.concat([nonce, cipher.getAuthTag(), bytes]).toString(
      "base64url",
    );
  }

  open(owner: Owner, sealed: string) {
    try {
      const bytes = Buffer.from(sealed, "base64url");
      if (
        bytes.length < 29 ||
        bytes.length > 540 ||
        bytes.toString("base64url") !== sealed
      )
        throw new WebSearchCredentialUnavailable();
      const decipher = createDecipheriv(
        "aes-256-gcm",
        this.derive("seal", false),
        bytes.subarray(0, 12),
      );
      decipher.setAAD(Buffer.from(this.owner(owner)));
      decipher.setAuthTag(bytes.subarray(12, 28));
      return webSearchApiKeySchema.parse(
        Buffer.concat([
          decipher.update(bytes.subarray(28)),
          decipher.final(),
        ]).toString("utf8"),
      );
    } catch {
      throw new WebSearchCredentialUnavailable();
    }
  }

  commandHash(owner: Owner, command: unknown) {
    return createHmac("sha256", this.derive("command", true))
      .update(JSON.stringify([this.owner(owner), command]))
      .digest("hex");
  }
}
